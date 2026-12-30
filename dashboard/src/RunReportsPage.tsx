import { TabPanel, tabProps, onTabKeyDown } from './navigation';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  computeRunTimeSplit,
  computeUsageSharePercent,
  formatReportDuration,
  formatReportPercent,
  formatReportTokens,
  formatReportUsd,
  isReportsSnapshotStale,
  reportsFixtureModeCopy,
  resolveCrossProjectTrace,
  resolveScorecardSwapPair,
  type DashboardReportsFixtureMode,
  type DashboardReportsPayload,
  type DashboardRoleScorecardView,
  type DashboardRoutingProposalView,
  type DashboardRunReportSummary,
  type DashboardRunStepUsageSummary,
  type DashboardScorecardMatchedRun,
  type DashboardScorecardRowView,
  type ScorecardSwapPair,
} from '../../src/dashboard-reports-contract';
import type { GroupingBucket } from '../../src/task-pr-report';
import {
  Badge,
  DataTable,
  EvidenceCard,
  formatDisplayTime,
  Icon,
  StateView,
  StatusLabel,
  type DataTableColumn,
} from './components';
import { readDashboardReports } from './reports-api';
import {
  fixtureRunReportsScorecards,
  readFixtureSelector,
} from './fixtures';

type ReportsViewTab = 'overview' | 'runs' | 'scorecard' | 'proposal';
type RunsSubTab = 'list' | 'roles' | 'models';
type ScorecardSubTab = 'matrix' | 'compare';
type InspectorSubTab = 'summary' | 'evidence' | 'steps';

type LoadState<T> =
  | { status: 'loading'; data: null; error: null }
  | { status: 'ready'; data: T; error: null }
  | { status: 'error'; data: null; error: string };

function loadingState<T>(): LoadState<T> {
  return { status: 'loading', data: null, error: null };
}

function parseViewTab(raw: string | null): ReportsViewTab {
  if (raw === 'runs' || raw === 'scorecard' || raw === 'proposal') return raw;
  return 'overview';
}

function parseRunsSubTab(raw: string | null): RunsSubTab {
  if (raw === 'roles' || raw === 'models') return raw;
  return 'list';
}

function parseScorecardSubTab(raw: string | null): ScorecardSubTab {
  if (raw === 'compare') return 'compare';
  return 'matrix';
}

function withQueryParam(path: string, query: URLSearchParams, keepKeys: readonly string[]): string {
  const next = new URLSearchParams();
  for (const key of keepKeys) {
    const value = key === 'fixture' ? readFixtureSelector(query) : query.get(key);
    if (value) next.set(key, value);
  }
  const suffix = next.toString() ? `?${next.toString()}` : '';
  return `${path}${suffix}`;
}

function outcomeStatusLabel(outcome: DashboardRunReportSummary['outcome']): string {
  switch (outcome) {
    case 'merged':
      return 'Done';
    case 'rejected':
      return 'Rejected';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    case 'in-progress':
      return 'In Progress';
  }
}

function proposalTone(status: string): 'accent' | 'success' | 'warning' | 'danger' | 'neutral' {
  switch (status) {
    case 'approved':
    case 'active':
      return 'success';
    case 'pending-approval':
    case 'draft':
    case 'proposed':
      return 'warning';
    case 'rejected':
      return 'danger';
    default:
      return 'neutral';
  }
}

function formatDeltaSummary(swap: ScorecardSwapPair): { costLabel: string | null; ciLabel: string | null } {
  const costLabel = swap.costDeltaPercent !== null && swap.currentRow && swap.proposedRow
    ? `${swap.costDeltaPercent > 0 ? '+' : ''}${swap.costDeltaPercent}% cost / merged PR (${formatReportUsd(swap.currentRow.costPerMergedPrMicros)} → ${formatReportUsd(swap.proposedRow.costPerMergedPrMicros)})`
    : null;
  const ciLabel = swap.ciDeltaPoints !== null && swap.currentRow && swap.proposedRow
    ? `${swap.ciDeltaPoints > 0 ? '+' : ''}${swap.ciDeltaPoints}pp first-pass CI (${formatReportPercent(swap.currentRow.firstPassCi.rate)} → ${formatReportPercent(swap.proposedRow.firstPassCi.rate)})`
    : null;
  return { costLabel, ciLabel };
}

function stepColumns(): readonly DataTableColumn<DashboardRunStepUsageSummary>[] {
  return [
    {
      key: 'step',
      header: 'Step',
      mono: true,
      render: (row) => (
        <div className="report-cell-stack">
          <strong>#{row.stepNumber} {row.step}</strong>
          <span className="muted">{row.role}</span>
        </div>
      ),
    },
    {
      key: 'model',
      header: 'Provider / Model',
      render: (row) => (
        <span className="mono">
          {row.provider ?? '—'} / {row.model ?? '—'}
        </span>
      ),
    },
    {
      key: 'duration',
      header: 'Duration',
      align: 'right',
      mono: true,
      render: (row) => formatReportDuration(row.durationMs),
    },
    {
      key: 'tokens',
      header: 'Tokens',
      align: 'right',
      mono: true,
      render: (row) => (
        <div className="report-cell-stack report-cell-right">
          <span>{row.tokensMeasured ? formatReportTokens(row.totalTokens) : '—'}</span>
          {row.tokensMeasured && (
            <span className="muted">
              {formatReportTokens(row.inputTokens)} / {formatReportTokens(row.outputTokens)}
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'cost',
      header: 'Cost',
      align: 'right',
      mono: true,
      render: (row) => <strong>{formatReportUsd(row.costMicros)}</strong>,
    },
  ];
}

function usageColumns(entityHeader: string, totalCostMicros: number): readonly DataTableColumn<GroupingBucket>[] {
  return [
    {
      key: 'key',
      header: entityHeader,
      mono: true,
      render: (row) => <strong>{row.key}</strong>,
    },
    {
      key: 'share',
      header: 'Share',
      render: (row) => {
        const pct = computeUsageSharePercent(row.costMicros, totalCostMicros);
        return (
          <div className="reports-share-cell">
            <div className="reports-share-track" aria-hidden="true">
              <span className="reports-share-fill" style={{ width: `${pct}%` }} />
            </div>
            <span className="mono muted">{pct}%</span>
          </div>
        );
      },
    },
    {
      key: 'runs',
      header: 'Runs',
      align: 'right',
      mono: true,
      render: (row) => row.runCount,
    },
    {
      key: 'tokens',
      header: 'Tokens',
      align: 'right',
      mono: true,
      render: (row) => formatReportTokens(row.totalTokens),
    },
    {
      key: 'cost',
      header: 'Cost',
      align: 'right',
      mono: true,
      render: (row) => <strong>{formatReportUsd(row.costMicros)}</strong>,
    },
  ];
}

function RunEvidenceDrawer({
  run,
  query,
  subTab,
  onSubTabChange,
  onClose,
}: {
  run: DashboardRunReportSummary | null;
  query: URLSearchParams;
  subTab: InspectorSubTab;
  onSubTabChange: (tab: InspectorSubTab) => void;
  onClose: () => void;
}) {
  const drawerRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => { onCloseRef.current = onClose; }, [onClose]);
  const inspectedRunKey = run ? `${run.jiraKey}#${run.run}` : null;

  useEffect(() => {
    if (!inspectedRunKey) return;
    const prevFocus = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const focusableSelector = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !drawerRef.current) return;
      const focusables = [...drawerRef.current.querySelectorAll<HTMLElement>(focusableSelector)];
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (event.shiftKey) {
        if (!active || active === first || !drawerRef.current.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (!active || active === last || !drawerRef.current.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      prevFocus?.focus();
    };
  }, [inspectedRunKey]);

  if (!run) return null;

  const timeSplit = computeRunTimeSplit(run);
  const findings = run.reviewerFindingsBySeverity;

  return (
    <div className="reports-drawer-backdrop" onClick={onClose}>
      <aside
        ref={drawerRef}
        id="run-evidence-inspector"
        role="dialog"
        aria-modal="true"
        aria-labelledby="run-drawer-title"
        className="reports-drawer"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="reports-drawer-header">
          <div className="reports-drawer-head-row">
            <div className="reports-drawer-title-group">
              <div className="badge-row">
                <Badge tone="accent"><span className="mono">{run.projectKey}</span></Badge>
                <StatusLabel status={outcomeStatusLabel(run.outcome)} />
                {run.riskLabel && <Badge tone="warning">{run.riskLabel}</Badge>}
              </div>
              <h2 id="run-drawer-title" className="mono">
                {run.jiraKey} · Run {run.run}
              </h2>
              <p className="muted">
                {run.model ?? 'default'}
                {run.tier ? ` (${run.tier})` : ''}
                {run.effort ? ` · Effort: ${run.effort}` : ''}
                {run.failureCategory ? ` · Failure: ${run.failureCategory}` : ''}
              </p>
            </div>
            <button
              ref={closeRef}
              type="button"
              className="secondary-button action-button-sm"
              aria-label="Close run inspector"
              onClick={onClose}
            >
              <Icon name="cross" />
            </button>
          </div>

          <div className="reports-drawer-tabs" role="tablist" onKeyDown={onTabKeyDown} aria-label="Run inspector sections">
            {(
              [
                { id: 'summary', label: 'Summary & time' },
                { id: 'evidence', label: 'PR & findings' },
                { id: 'steps', label: 'Step usage' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                {...tabProps('reports-inspector', tab.id, subTab === tab.id)}
                className={`reports-subtab${subTab === tab.id ? ' is-active' : ''}`}
                onClick={() => onSubTabChange(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </header>

        <div className="reports-drawer-body">
          <TabPanel group="reports-inspector" tab={subTab}>
          {subTab === 'summary' && (
            <div className="reports-drawer-section">
              <dl className="reports-drawer-metrics">
                <div>
                  <dt>Total cost</dt>
                  <dd className="mono reports-drawer-metric-lg">{formatReportUsd(run.costMicros)}</dd>
                </div>
                <div>
                  <dt>Tokens</dt>
                  <dd className="mono reports-drawer-metric-lg">{formatReportTokens(run.tokens.totalTokens)}</dd>
                  <dd className="mono muted">
                    {formatReportTokens(run.tokens.inputTokens)} in / {formatReportTokens(run.tokens.outputTokens)} out
                  </dd>
                </div>
                <div>
                  <dt>CI status</dt>
                  <dd className="mono">{run.ciRuns} runs · {run.ciFailures} failures</dd>
                  <dd className={run.ciPassedFirstTime ? 'reports-tone-success' : 'reports-tone-warning'}>
                    {run.ciPassedFirstTime === true
                      ? 'First-pass CI'
                      : run.ciPassedFirstTime === false
                        ? 'Retry required'
                        : 'Not measured'}
                  </dd>
                </div>
                <div>
                  <dt>Review &amp; retries</dt>
                  <dd className="mono">
                    <strong>{run.reviewRounds} rounds</strong> · {run.retries} retries
                  </dd>
                </div>
              </dl>

              <div className="reports-time-section">
                <div className="split">
                  <strong className="reports-time-heading">
                    <Icon name="clock" />
                    Lead time breakdown
                  </strong>
                  <span className="mono muted">
                    Duration {formatReportDuration(run.durationMs)} · Lead {formatReportDuration(run.leadTimeMs)}
                  </span>
                </div>
                <div
                  className="reports-time-bar"
                  role="img"
                  aria-label={`Agent working ${formatReportDuration(run.agentWorkingTimeMs)} (${timeSplit.agentPct}%), Human waiting ${formatReportDuration(run.humanWaitingTimeMs)} (${timeSplit.humanPct}%), Other lead time ${timeSplit.otherLabel} (${timeSplit.otherPct}%)`}
                >
                  <span className="reports-time-seg is-agent" style={{ width: `${timeSplit.agentPct}%` }} />
                  <span className="reports-time-seg is-human" style={{ width: `${timeSplit.humanPct}%` }} />
                  <span className="reports-time-seg is-other" style={{ width: `${timeSplit.otherPct}%` }} />
                </div>
                <div className="reports-time-legend mono">
                  <div>
                    <span className="muted">Agent</span>
                    <strong className="reports-tone-accent">{formatReportDuration(run.agentWorkingTimeMs)}</strong>
                    <span className="muted">{timeSplit.agentPct}%</span>
                  </div>
                  <div>
                    <span className="muted">Human wait</span>
                    <strong className="reports-tone-warning">{formatReportDuration(run.humanWaitingTimeMs)}</strong>
                    <span className="muted">{timeSplit.humanPct}%</span>
                  </div>
                  <div>
                    <span className="muted">Other</span>
                    <strong>{timeSplit.otherLabel}</strong>
                    <span className="muted">{timeSplit.otherPct}%</span>
                  </div>
                </div>
              </div>

              {run.pullRequest && (
                <div className="inset reports-pr-callout">
                  <div className="split">
                    <strong>PR #{run.pullRequest.number}: {run.pullRequest.title}</strong>
                    <a href={run.pullRequest.url} target="_blank" rel="noreferrer" className="inline-link">
                      GitHub<Icon name="external" />
                    </a>
                  </div>
                  <p className="mono muted">
                    {run.pullRequest.branch} · {run.pullRequest.filesChanged} files
                    {run.pullRequest.linesAdded !== null && run.pullRequest.linesDeleted !== null
                      ? ` (+${run.pullRequest.linesAdded} / -${run.pullRequest.linesDeleted})`
                      : ''}
                  </p>
                </div>
              )}

              <dl className="reports-governance-grid">
                <div>
                  <dt>Interventions</dt>
                  <dd className="mono">{run.humanInterventions}</dd>
                </div>
                <div>
                  <dt>Escalations</dt>
                  <dd className="mono">{run.escalationsCount}</dd>
                </div>
                <div>
                  <dt>Memory proposals</dt>
                  <dd className="mono">{run.memoryProposals}</dd>
                </div>
              </dl>
            </div>
          )}

          {subTab === 'evidence' && (
            <div className="reports-drawer-section">
              {run.pullRequest ? (
                <div className="inset reports-pr-callout">
                  <div className="split">
                    <strong>PR #{run.pullRequest.number}: {run.pullRequest.title}</strong>
                    <a href={run.pullRequest.url} target="_blank" rel="noreferrer" className="inline-link">
                      GitHub<Icon name="external" />
                    </a>
                  </div>
                  <p className="mono muted">
                    Branch: {run.pullRequest.branch} · Diff: {run.pullRequest.filesChanged} files
                    {run.pullRequest.linesAdded !== null && run.pullRequest.linesDeleted !== null
                      ? ` (+${run.pullRequest.linesAdded} / -${run.pullRequest.linesDeleted})`
                      : ''}
                  </p>
                  <p className="mono muted reports-url-break">{run.pullRequest.url}</p>
                  <p className={run.pullRequest.mergedAt ? 'reports-tone-success' : 'muted'}>
                    {run.pullRequest.mergedAt
                      ? `Merged ${formatDisplayTime(run.pullRequest.mergedAt)}`
                      : 'Not merged'}
                  </p>
                </div>
              ) : (
                <p className="inset">No pull request evidence was recorded for this Run.</p>
              )}

              <div className="reports-drawer-block">
                <div className="split">
                  <strong>Rework rounds</strong>
                  <span className="mono">{run.rework.totalRounds} total</span>
                </div>
                <div className="reports-tile-grid is-3">
                  <div className="reports-tile">
                    <span className="muted">CI fixes</span>
                    <strong className="mono">{run.rework.ciCorrectionRounds}</strong>
                  </div>
                  <div className="reports-tile">
                    <span className="muted">Review fixes</span>
                    <strong className="mono">{run.rework.reviewCorrectionRounds}</strong>
                  </div>
                  <div className="reports-tile">
                    <span className="muted">Rejections</span>
                    <strong className={`mono${run.rework.humanRejectionRounds > 0 ? ' reports-tone-danger' : ''}`}>
                      {run.rework.humanRejectionRounds}
                    </strong>
                  </div>
                </div>
              </div>

              <div className="reports-drawer-block">
                <div className="split">
                  <strong>Reviewer findings</strong>
                  <span className="mono">{findings.total} total</span>
                </div>
                <div className="reports-tile-grid is-4">
                  <div className="reports-tile">
                    <span className="muted">Critical</span>
                    <strong className="mono">{findings.critical}</strong>
                  </div>
                  <div className="reports-tile">
                    <span className="muted">Major</span>
                    <strong className={`mono${findings.major > 0 ? ' reports-tone-warning' : ''}`}>{findings.major}</strong>
                  </div>
                  <div className="reports-tile">
                    <span className="muted">Minor</span>
                    <strong className="mono">{findings.minor}</strong>
                  </div>
                  <div className="reports-tile">
                    <span className="muted">Notes</span>
                    <strong className="mono muted">{findings.note}</strong>
                  </div>
                </div>
              </div>
            </div>
          )}

          {subTab === 'steps' && (
            <div className="reports-drawer-section">
              <p className="muted">
                {run.stepUsage.length} recorded pipeline step{run.stepUsage.length === 1 ? '' : 's'} · Unmeasured token counts appear as <span className="mono">—</span>.
              </p>
              <DataTable
                ariaLabel={`Step usage for ${run.runKey}`}
                columns={stepColumns()}
                rows={run.stepUsage}
                rowKey={(row) => `${row.stepNumber}:${row.step}:${row.role}`}
                emptyTitle="No step usage recorded"
                emptyBody="No per-step token or cost records were stored for this Run."
              />
            </div>
          )}
          </TabPanel>
        </div>

        <footer className="reports-drawer-footer">
          <a
            className="primary-button"
            href={withQueryParam(run.taskDetailHref, query, ['fixture'])}
          >
            Open Task detail
            <Icon name="chevron" />
          </a>
          <button type="button" className="secondary-button" onClick={onClose}>
            Close
          </button>
        </footer>
      </aside>
    </div>
  );
}

function RoutingProposalHighlight({
  proposal,
  swap,
  query,
  onReviewProposal,
  onCompareModels,
}: {
  proposal: DashboardRoutingProposalView;
  swap: ScorecardSwapPair;
  query: URLSearchParams;
  onReviewProposal: () => void;
  onCompareModels: () => void;
}) {
  const deltas = formatDeltaSummary(swap);
  const settingsHref = withQueryParam(proposal.settingsHref.split('?')[0], query, ['fixture', 'project']);
  const primaryChange = swap.primaryChange ?? proposal.changes[0] ?? null;

  return (
    <section className="card reports-proposal-hero" aria-label="Proposed routing change">
      <div className="reports-proposal-hero-body">
        <div className="badge-row">
          <Badge tone={proposalTone(proposal.status)}>{proposal.status}</Badge>
          {proposal.pullRequest && (
            <span className="mono muted">PR #{proposal.pullRequest.number}</span>
          )}
          <span className="muted">Scorecard {proposal.month}</span>
        </div>
        <h2>
          Proposed routing change
          {primaryChange?.proposed && (
            <>
              {' — '}Switch default {primaryChange.role} from{' '}
              <span className="mono reports-tone-warning">{primaryChange.current.model}</span> to{' '}
              <span className="mono reports-tone-success">{primaryChange.proposed.model}</span>
            </>
          )}
        </h2>
        <p className="muted">
          {deltas.costLabel || deltas.ciLabel
            ? [deltas.costLabel, deltas.ciLabel].filter(Boolean).join(' · ')
            : proposal.summary}
        </p>
      </div>
      <div className="reports-proposal-hero-actions">
        <button type="button" className="primary-button" onClick={onReviewProposal}>
          Review proposal
          <Icon name="chevron" />
        </button>
        {swap.currentRow && swap.proposedRow && (
          <button type="button" className="secondary-button" onClick={onCompareModels}>
            Compare models
          </button>
        )}
        <a className="secondary-button" href={settingsHref}>
          Open routing settings
          <Icon name="chevron" />
        </a>
      </div>
    </section>
  );
}

function ScorecardComparisonCards({
  swap,
  selectedRunKey,
  onTraceRun,
  onOpenProposal,
  proposalPrNumber,
}: {
  swap: ScorecardSwapPair;
  selectedRunKey: string | null;
  onTraceRun: (matched: DashboardScorecardMatchedRun) => void;
  onOpenProposal: () => void;
  proposalPrNumber: number | null;
}) {
  if (!swap.currentRow || !swap.proposedRow) {
    return (
      <p className="inset">
        No side-by-side model swap comparison is available for this scorecard month.
      </p>
    );
  }

  const cards = [
    { row: swap.currentRow, label: 'Current default', variant: 'is-current' as const },
    { row: swap.proposedRow, label: 'Proposed default', variant: 'is-proposed' as const },
  ];

  return (
    <div className="reports-subview">
      <div className="reports-compare-grid">
        {cards.map(({ row, label, variant }) => (
          <article key={`${row.role}:${row.provider}:${row.model}:${row.tier}`} className={`card reports-compare-card ${variant}`}>
            <div className="reports-compare-head">
              <span className={variant === 'is-current' ? 'reports-tone-warning' : 'reports-tone-success'}>
                {label} · {row.role}
              </span>
              <h3 className="mono">
                {row.provider} / {row.model} <span className="muted">({row.tier})</span>
              </h3>
            </div>

            <dl className="reports-compare-metrics">
              <div>
                <dt>Cost / merged PR</dt>
                <dd className={`mono reports-compare-big ${variant === 'is-current' ? 'reports-tone-warning' : 'reports-tone-success'}`}>
                  {formatReportUsd(row.costPerMergedPrMicros)}
                </dd>
                <dd className="mono muted">{formatReportUsd(row.costMicros)} total</dd>
              </div>
              <div>
                <dt>First-pass CI</dt>
                <dd className={`mono reports-compare-big ${variant === 'is-current' ? 'reports-tone-warning' : 'reports-tone-success'}`}>
                  {formatReportPercent(row.firstPassCi.rate)}
                </dd>
                <dd className="mono muted">
                  {row.firstPassCi.passed} / {row.firstPassCi.measured} measured
                </dd>
              </div>
              <div>
                <dt>Runs / merged</dt>
                <dd className="mono">{row.runCount} / {row.mergedPullRequests}</dd>
              </div>
              <div>
                <dt>Escalations</dt>
                <dd className="mono">{row.escalations.total} ({row.escalations.averagePerRun.toFixed(2)} avg)</dd>
              </div>
              <div className="reports-compare-span">
                <dt>Review rounds &amp; findings</dt>
                <dd className="mono">
                  {row.rework.averagePerRun.toFixed(1)} avg · {row.findingsBySeverity.critical}C / {row.findingsBySeverity.major}M / {row.findingsBySeverity.minor}m, {row.findingsBySeverity.note} notes ({row.findingsBySeverity.total} total)
                </dd>
              </div>
            </dl>

            <div className="reports-compare-trace">
              <span className="muted">Trace matched runs</span>
              <div className="trace-run-list">
                {row.matchedRuns.length === 0 ? (
                  <span className="muted">No runs</span>
                ) : (
                  row.matchedRuns.map((matched) => (
                    <button
                      key={`cmp-${row.model}-${matched.runKey}`}
                      type="button"
                      className={`trace-run-button${matched.runKey === selectedRunKey ? ' is-selected' : ''}`}
                      aria-label={`Inspect run ${matched.runKey}`}
                      onClick={() => onTraceRun(matched)}
                    >
                      <span className="mono">{matched.runKey}</span>
                      {matched.prNumber !== null && <span className="muted">PR #{matched.prNumber}</span>}
                      {matched.costMicros > 0 && <strong className="mono">{formatReportUsd(matched.costMicros)}</strong>}
                    </button>
                  ))
                )}
              </div>
            </div>
          </article>
        ))}
      </div>

      <div className="inset reports-compare-footer">
        <span className="muted">
          Other roles reviewed (keep current):{' '}
          {swap.stableRows.length === 0
            ? 'None'
            : swap.stableRows.map((row) => `${row.role} (${row.provider}/${row.model})`).join(' · ')}
        </span>
        <button type="button" className="link-button" onClick={onOpenProposal}>
          {proposalPrNumber ? `Open PR #${proposalPrNumber} proposal` : 'Open routing proposal'}
        </button>
      </div>
    </div>
  );
}

function RoutingProposalWorkspace({
  scorecard,
  swap,
  query,
}: {
  scorecard: DashboardRoleScorecardView | null;
  swap: ScorecardSwapPair;
  query: URLSearchParams;
}) {
  const proposal = scorecard?.proposal ?? null;
  if (!scorecard || !proposal) {
    return (
      <StateView
        kind="empty"
        title="No routing change proposal for this month"
        body="When monthly role scorecards identify a better model assignment, the proposed routing PR will appear here."
      />
    );
  }

  const deltas = formatDeltaSummary(swap);
  const settingsHref = withQueryParam(proposal.settingsHref.split('?')[0], query, ['fixture', 'project']);
  const keepRoles = scorecard.routingReview.filter((item) => item.proposed === null);

  return (
    <div className="reports-subview reports-proposal-view">
      <div className="reports-subview-header">
        <div>
          <div className="badge-row">
            <Badge tone={proposalTone(proposal.status)}>{proposal.status}</Badge>
            <span className="mono muted">Created {formatDisplayTime(proposal.createdAt)}</span>
            {proposal.baselineVersionId && (
              <span className="mono muted">Baseline {proposal.baselineVersionId.slice(0, 8)}</span>
            )}
          </div>
          <h2>Proposed routing change — {proposal.month}</h2>
          <p>{proposal.summary}</p>
        </div>
      </div>

      <section className="card reports-proposal-card" aria-label="Routing change details">
        {proposal.changes.map((change) => (
          <div key={change.role} className="reports-proposal-transition">
            <span className="muted">Default model transition · {change.role}</span>
            <div className="reports-transition-line mono">
              <strong className="reports-tone-warning">
                {change.current.agent} / {change.current.model}
              </strong>
              <span className="muted" aria-hidden="true">→</span>
              <strong className="reports-tone-success">
                {change.proposed ? `${change.proposed.agent} / ${change.proposed.model}` : 'keep current'}
              </strong>
            </div>
            {change.reasons.map((reason) => (
              <p key={reason} className="muted">{reason}</p>
            ))}
          </div>
        ))}

        {(deltas.costLabel || deltas.ciLabel) && (
          <div className="reports-proposal-impacts">
            {deltas.costLabel && (
              <div>
                <span className="muted">Cost impact</span>
                <strong className="mono reports-tone-success">{deltas.costLabel}</strong>
              </div>
            )}
            {deltas.ciLabel && (
              <div>
                <span className="muted">Quality impact</span>
                <strong className="mono reports-tone-accent">{deltas.ciLabel}</strong>
              </div>
            )}
          </div>
        )}

        {keepRoles.length > 0 && (
          <p className="muted reports-keep-roles">
            Other roles reviewed (keep current):{' '}
            <span className="mono">
              {keepRoles.map((item) => `${item.role} (${item.current.agent}/${item.current.model})`).join(' · ')}
            </span>
          </p>
        )}

        <div className="card-actions">
          {proposal.pullRequest && (
            <a
              className="primary-button"
              href={proposal.pullRequest.url}
              target="_blank"
              rel="noreferrer"
            >
              PR #{proposal.pullRequest.number}: {proposal.pullRequest.title}
              <Icon name="external" />
            </a>
          )}
          <a className="secondary-button" href={settingsHref}>
            Open routing settings
            <Icon name="chevron" />
          </a>
        </div>

        <p className="mono muted reports-url-break">
          Settings target: {settingsHref}
          {proposal.pullRequest ? ` · Pull request URL: ${proposal.pullRequest.url}` : ''}
        </p>
      </section>
    </div>
  );
}

export function RunReportsPage({
  query,
  navigate,
}: {
  query: URLSearchParams;
  navigate: (path: string, query?: URLSearchParams) => void;
}) {
  const project = query.get('project') ?? '';
  const month = query.get('month') ?? '';
  const fixture = readFixtureSelector(query);
  const activeView = parseViewTab(query.get('view'));
  const runsSubTab = parseRunsSubTab(query.get('sub'));
  const scorecardSubTab = parseScorecardSubTab(query.get('sub'));
  const requestedRunKey = query.get('run');

  const [state, setState] = useState<LoadState<DashboardReportsPayload>>(() => loadingState<DashboardReportsPayload>());
  const [reloadIndex, setReloadIndex] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const inspectorSubTab: InspectorSubTab = query.get('inspector') === 'evidence' ? 'evidence' : query.get('inspector') === 'steps' ? 'steps' : 'summary';
  const [snapshotOpen, setSnapshotOpen] = useState(false);
  const [traceNotice, setTraceNotice] = useState<string | null>(null);

  useEffect(() => {
    if (traceNotice && project !== '') {
      setTraceNotice(null);
    }
  }, [project, traceNotice]);

  useEffect(() => {
    let cancelled = false;
    if (fixture === 'loading') {
      setState(loadingState());
      return () => { cancelled = true; };
    }
    if (fixture === 'error') {
      setState({ status: 'error', data: null, error: reportsFixtureModeCopy.error.body });
      return () => { cancelled = true; };
    }
    if (fixture) {
      const mode: DashboardReportsFixtureMode = fixture === 'empty'
        ? 'empty'
        : fixture === 'stale'
          ? 'stale'
          : 'reports';
      setState({
        status: 'ready',
        data: fixtureRunReportsScorecards(mode, project || undefined, month || undefined),
        error: null,
      });
      return () => { cancelled = true; };
    }
    setState(loadingState());
    readDashboardReports({
      project: project || undefined,
      month: month || undefined,
    })
      .then((data) => {
        if (!cancelled) {
          setNowMs(Date.now());
          setState({ status: 'ready', data, error: null });
        }
      })
      .catch((error: Error) => {
        if (!cancelled) setState({ status: 'error', data: null, error: error.message });
      });
    return () => { cancelled = true; };
  }, [fixture, project, month, reloadIndex]);

  useEffect(() => {
    if (fixture) return;
    const interval = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(interval);
  }, [fixture]);

  const updateQuery = (updates: {
    project?: string;
    month?: string;
    view?: ReportsViewTab;
    sub?: string | null;
    run?: string | null;
    inspector?: InspectorSubTab | null;
  }) => {
    const next = new URLSearchParams(query);
    if (updates.project !== undefined) {
      if (updates.project) next.set('project', updates.project);
      else next.delete('project');
    }
    if (updates.month !== undefined) {
      if (updates.month) next.set('month', updates.month);
      else next.delete('month');
    }
    if (updates.view !== undefined) {
      if (updates.view === 'overview') next.delete('view');
      else next.set('view', updates.view);
    }
    if (updates.sub !== undefined) {
      if (updates.sub) next.set('sub', updates.sub);
      else next.delete('sub');
    }
    if (updates.run !== undefined) {
      if (updates.run) next.set('run', updates.run);
      else next.delete('run');
    }
    if (updates.inspector !== undefined) {
      if (updates.inspector && updates.inspector !== 'summary') next.set('inspector', updates.inspector);
      else next.delete('inspector');
    }
    navigate('/dashboard/reports', next);
  };

  const inspectRun = (runKey: string) => {
    setTraceNotice(null);
    updateQuery({ run: runKey, inspector: null });
  };

  const inspectMatchedRun = (matched: DashboardScorecardMatchedRun) => {
    const resolution = resolveCrossProjectTrace(project, matched);
    if (resolution.didResetFilter) {
      setTraceNotice(`Project filter reset from ${project} to All to inspect ${resolution.nextRunKey}.`);
      updateQuery({ project: resolution.nextProject, run: resolution.nextRunKey, inspector: null });
    } else {
      setTraceNotice(null);
      updateQuery({ run: resolution.nextRunKey, inspector: null });
    }
  };

  const data = state.data;
  const projects = useMemo(
    () => [...new Set([...(data?.projects ?? []), ...(project ? [project] : [])])].sort(),
    [data?.projects, project],
  );
  const swap = useMemo(() => resolveScorecardSwapPair(data?.scorecard ?? null), [data?.scorecard]);

  const isStale = state.status === 'ready' && (
    fixture === 'stale'
    || (!fixture && isReportsSnapshotStale(state.data.generatedAt, nowMs, state.data.staleThresholdMs))
  );
  const selectedRun = requestedRunKey
    ? (data?.runs.find((run) => run.runKey === requestedRunKey) ?? null)
    : null;
  const totalReviewRounds = data ? data.runs.reduce((sum, run) => sum + run.reviewRounds, 0) : 0;

  const scorecardColumns: readonly DataTableColumn<DashboardScorecardRowView>[] = [
    {
      key: 'role',
      header: 'Role & model',
      render: (row) => {
        const isCurrent = row === swap.currentRow;
        const isProposed = row === swap.proposedRow;
        return (
          <div className="report-cell-stack">
            <div className="reports-inline-meta">
              <strong>{row.role}</strong>
              {isCurrent && <Badge tone="warning">Current default</Badge>}
              {isProposed && <Badge tone="success">Proposed</Badge>}
            </div>
            <span className="mono muted">{row.provider} / {row.model} ({row.tier})</span>
          </div>
        );
      },
    },
    {
      key: 'runs',
      header: 'Runs / Merged',
      align: 'right',
      mono: true,
      render: (row) => `${row.runCount} / ${row.mergedPullRequests}`,
    },
    {
      key: 'costPerPr',
      header: 'Cost / Merged',
      align: 'right',
      mono: true,
      render: (row) => (
        <div className="report-cell-stack report-cell-right">
          <strong className={row === swap.currentRow ? 'reports-tone-warning' : row === swap.proposedRow ? 'reports-tone-success' : undefined}>
            {formatReportUsd(row.costPerMergedPrMicros)}
          </strong>
          <span className="muted">{formatReportUsd(row.costMicros)} total</span>
        </div>
      ),
    },
    {
      key: 'ci',
      header: 'First-pass CI',
      align: 'right',
      mono: true,
      render: (row) => (
        <div className="report-cell-stack report-cell-right">
          <strong className={row === swap.proposedRow ? 'reports-tone-success' : row === swap.currentRow ? 'reports-tone-warning' : undefined}>
            {formatReportPercent(row.firstPassCi.rate)}
          </strong>
          <span className="muted">{row.firstPassCi.passed}/{row.firstPassCi.measured}</span>
        </div>
      ),
    },
    {
      key: 'rework',
      header: 'Review / Findings',
      align: 'right',
      render: (row) => (
        <div className="report-cell-stack report-cell-right">
          <span className="mono">{row.rework.averagePerRun.toFixed(1)} avg</span>
          <span className="muted">
            {row.findingsBySeverity.critical}C / {row.findingsBySeverity.major}M / {row.findingsBySeverity.minor}m
          </span>
        </div>
      ),
    },
    {
      key: 'escalations',
      header: 'Escalations',
      align: 'right',
      mono: true,
      render: (row) => (
        <div className="report-cell-stack report-cell-right">
          <span>{row.escalations.total}</span>
          <span className="muted">{row.escalations.averagePerRun.toFixed(2)} avg</span>
        </div>
      ),
    },
    {
      key: 'trace',
      header: 'Trace to Run',
      render: (row) => (
        <div className="trace-run-list">
          {row.matchedRuns.length === 0 ? (
            <span className="muted">No runs</span>
          ) : (
            row.matchedRuns.map((matched) => (
              <button
                key={matched.runKey}
                type="button"
                className={`trace-run-button${matched.runKey === selectedRun?.runKey ? ' is-selected' : ''}`}
                aria-label={`Inspect run ${matched.runKey}`}
                aria-pressed={matched.runKey === selectedRun?.runKey}
                onClick={() => inspectMatchedRun(matched)}
              >
                <span className="mono">{matched.runKey}</span>
                {matched.prNumber !== null && <span className="muted">PR #{matched.prNumber}</span>}
                {matched.costMicros > 0 && <strong className="mono">{formatReportUsd(matched.costMicros)}</strong>}
              </button>
            ))
          )}
        </div>
      ),
    },
  ];

  const runColumns: readonly DataTableColumn<DashboardRunReportSummary>[] = [
    {
      key: 'run',
      header: 'Run & branch',
      render: (row) => (
        <div className="report-cell-stack">
          <div className="reports-inline-meta">
            <button
              type="button"
              className="link-button mono"
              onClick={() => inspectRun(row.runKey)}
            >
              {row.runKey}
            </button>
            <Badge tone="accent"><span className="mono">{row.projectKey}</span></Badge>
          </div>
          <span className="mono muted">
            {row.pullRequest ? `PR #${row.pullRequest.number} · ${row.pullRequest.branch}` : 'No PR recorded'}
          </span>
        </div>
      ),
    },
    {
      key: 'outcome',
      header: 'Outcome & model',
      render: (row) => (
        <div className="report-cell-stack">
          <div className="reports-inline-meta">
            <StatusLabel status={outcomeStatusLabel(row.outcome)} />
            {row.riskLabel && <Badge tone="warning">{row.riskLabel}</Badge>}
          </div>
          <span className="mono muted">
            {row.model ?? 'default'}
            {row.tier ? ` (${row.tier})` : ''}
            {row.effort ? ` · ${row.effort}` : ''}
          </span>
        </div>
      ),
    },
    {
      key: 'cost',
      header: 'Cost & tokens',
      align: 'right',
      mono: true,
      render: (row) => (
        <div className="report-cell-stack report-cell-right">
          <strong>{formatReportUsd(row.costMicros)}</strong>
          <span className="muted">{formatReportTokens(row.tokens.totalTokens)}</span>
        </div>
      ),
    },
    {
      key: 'wait',
      header: 'Human wait',
      align: 'right',
      mono: true,
      render: (row) => (
        <span className={row.humanWaitingTimeMs >= 3 * 3_600_000 ? 'reports-tone-warning' : undefined}>
          {formatReportDuration(row.humanWaitingTimeMs)}
        </span>
      ),
    },
    {
      key: 'reviews',
      header: 'Review / CI',
      align: 'right',
      mono: true,
      render: (row) => (
        <div className="report-cell-stack report-cell-right">
          <span>{row.reviewRounds} rev · {row.ciRuns} CI</span>
          <span className={row.ciPassedFirstTime ? 'reports-tone-success' : 'reports-tone-warning'}>
            {row.ciPassedFirstTime === true
              ? '1st-pass pass'
              : row.ciPassedFirstTime === false
                ? `${row.ciFailures} CI fail`
                : '—'}
          </span>
        </div>
      ),
    },
    {
      key: 'duration',
      header: 'Duration',
      align: 'right',
      mono: true,
      render: (row) => (
        <div className="report-cell-stack report-cell-right">
          <span>{formatReportDuration(row.durationMs)}</span>
          <span className="muted">lead {formatReportDuration(row.leadTimeMs)}</span>
        </div>
      ),
    },
    {
      key: 'evidence',
      header: 'Evidence',
      align: 'right',
      render: (row) => (
        <button
          type="button"
          className="trace-run-button"
          aria-label={`Inspect run ${row.runKey}`}
          onClick={() => inspectRun(row.runKey)}
        >
          Inspect
          <Icon name="chevron" />
        </button>
      ),
    },
  ];

  const isEmpty = state.status === 'ready' && state.data.runs.length === 0 && !state.data.scorecard;

  const viewTabs: readonly { id: ReportsViewTab; label: string; count?: string }[] = [
    { id: 'overview', label: 'Overview' },
    { id: 'runs', label: 'Runs & Usage', count: data ? String(data.runs.length) : undefined },
    { id: 'scorecard', label: 'Role Scorecard', count: data?.scorecard?.month },
    {
      id: 'proposal',
      label: 'Routing Change',
      count: data?.scorecard?.proposal?.pullRequest ? `PR #${data.scorecard.proposal.pullRequest.number}` : undefined,
    },
  ];

  return (
    <main className="page reports-page">
      <header className="page-heading">
        <div className="heading-row">
          <div>
            <h1>
              Run reports &amp; role scorecards
              {state.status === 'ready' && (
                <span className="count">
                  {state.data.summary.totalRuns} runs · {formatReportUsd(state.data.summary.totalCostMicros)}
                </span>
              )}
            </h1>
            <p>Project-filtered delivery performance, PR evidence, usage share, and monthly role scorecards.</p>
          </div>
          {state.status === 'ready' && (
            <div className="snapshot-meta">
              <span className="muted">Snapshot: {formatDisplayTime(state.data.generatedAt)}</span>
              <button
                type="button"
                className="secondary-button"
                aria-label="Refresh reports and scorecards"
                onClick={() => setReloadIndex((value) => value + 1)}
              >
                <Icon name="retry" />Refresh
              </button>
            </div>
          )}
        </div>

        <div className="reports-controls">
          <div className="project-filter" role="group" aria-label="Filter by project">
            <Icon name="filter" />
            <span>Project:</span>
            {['', ...projects].map((key) => (
              <button
                key={key}
                type="button"
                aria-pressed={project === key}
                onClick={() => {
                  const nextRun = key === ''
                    ? (selectedRun?.runKey ?? null)
                    : (selectedRun && selectedRun.projectKey === key ? selectedRun.runKey : null);
                  setTraceNotice(null);
                  updateQuery({ project: key, run: nextRun });
                }}
              >
                {key || 'All'}
              </button>
            ))}
          </div>

          {data && data.availableMonths.length > 0 && (
            <div className="project-filter" role="group" aria-label="Select scorecard month">
              <Icon name="clock" />
              <span>Scorecard:</span>
              {data.availableMonths.map((item) => (
                <button
                  key={item.month}
                  type="button"
                  aria-pressed={(month || data.selectedMonth) === item.month}
                  onClick={() => updateQuery({ month: item.month })}
                >
                  {item.month}
                </button>
              ))}
            </div>
          )}
        </div>

        {state.status === 'ready' && !isEmpty && (
          <div className="reports-view-bar">
            <div className="reports-tablist" role="tablist" onKeyDown={onTabKeyDown} aria-label="Reports sections">
              {viewTabs.map((tab) => {
                const isActive = activeView === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    {...tabProps('reports-view', tab.id, isActive)}
                    className={`reports-tab${isActive ? ' is-active' : ''}`}
                    onClick={() => updateQuery({ view: tab.id, sub: null })}
                  >
                    <span>{tab.label}</span>
                    {tab.count && (
                      <span className={`reports-tab-count mono${tab.id === 'proposal' ? ' is-highlight' : ''}`}>
                        {tab.count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </header>

      {isStale && (
        <div className="outcome health-stale-banner" role="status">
          <Icon name="clock" />
          <div className="health-stale-body">
            <strong>{reportsFixtureModeCopy.stale.title}</strong>
            <p>{reportsFixtureModeCopy.stale.body}</p>
          </div>
          <button
            type="button"
            className="secondary-button action-button-sm"
            aria-label="Refresh reports and scorecards"
            onClick={() => setReloadIndex((value) => value + 1)}
          >
            <Icon name="retry" />Refresh
          </button>
        </div>
      )}

      {traceNotice && project === '' && (
        <div className="outcome reports-trace-banner" role="status">
          <Icon name="filter" />
          <div className="health-stale-body">
            <strong>Project filter updated</strong>
            <p>{traceNotice}</p>
          </div>
          <button
            type="button"
            className="secondary-button action-button-sm"
            aria-label="Dismiss trace notice"
            onClick={() => setTraceNotice(null)}
          >
            <Icon name="cross" />
          </button>
        </div>
      )}

      {state.status === 'loading' && (
        <StateView
          kind="loading"
          title={reportsFixtureModeCopy.loading.title}
          body={reportsFixtureModeCopy.loading.body}
        />
      )}

      {state.status === 'error' && (
        <StateView
          kind="error"
          title={reportsFixtureModeCopy.error.title}
          body={state.error || reportsFixtureModeCopy.error.body}
          action={
            <button
              type="button"
              className="primary-button"
              onClick={() => setReloadIndex((value) => value + 1)}
            >
              <Icon name="retry" />Retry
            </button>
          }
        />
      )}

      {isEmpty && (
        <StateView
          kind="empty"
          title={reportsFixtureModeCopy.empty.title}
          body={reportsFixtureModeCopy.empty.body}
          action={project ? (
            <button
              type="button"
              className="secondary-button"
              onClick={() => updateQuery({ project: '' })}
            >
              Show all projects
            </button>
          ) : undefined}
        />
      )}

      {state.status === 'ready' && !isEmpty && (
        <>
          <TabPanel group="reports-view" tab={activeView}>
          {activeView === 'overview' && (
            <div className="reports-overview">
              <section className="reports-kpi-strip" aria-label="Run report summary">
                <button
                  type="button"
                  className="reports-kpi-cell"
                  onClick={() => updateQuery({ view: 'runs', sub: 'list' })}
                >
                  <span className="health-kpi-label">Total cost</span>
                  <strong className="health-kpi-value mono">{formatReportUsd(state.data.summary.totalCostMicros)}</strong>
                  <span className="reports-kpi-sub mono muted">
                    Cost / merged PR: {formatReportUsd(state.data.summary.costPerMergedPrMicros)} · {formatReportTokens(state.data.summary.totalTokens.totalTokens)} tokens
                  </span>
                </button>
                <button
                  type="button"
                  className="reports-kpi-cell"
                  onClick={() => updateQuery({ view: 'runs', sub: 'list' })}
                >
                  <span className="health-kpi-label">PR outcomes</span>
                  <strong className="health-kpi-value mono">{state.data.summary.mergedPrs} merged</strong>
                  <span className="reports-kpi-sub mono reports-tone-warning">
                    {formatReportPercent(state.data.summary.firstPassCi.rate)} first-pass CI ({state.data.summary.firstPassCi.passed}/{state.data.summary.firstPassCi.measured})
                  </span>
                </button>
                <button
                  type="button"
                  className="reports-kpi-cell"
                  onClick={() => updateQuery({ view: 'runs', sub: 'list' })}
                >
                  <span className="health-kpi-label">Human waiting time</span>
                  <strong className="health-kpi-value mono">{formatReportDuration(state.data.summary.totalHumanWaitingMs)}</strong>
                  <span className="reports-kpi-sub mono muted">
                    Avg {formatReportDuration(state.data.summary.averageHumanWaitingMs)} across gates
                  </span>
                </button>
                <button
                  type="button"
                  className="reports-kpi-cell"
                  onClick={() => updateQuery({ view: 'scorecard', sub: 'matrix' })}
                >
                  <span className="health-kpi-label">Review rounds</span>
                  <strong className="health-kpi-value mono">{totalReviewRounds} rounds</strong>
                  <span className="reports-kpi-sub mono muted">
                    {state.data.summary.averageReviewRounds !== null
                      ? `${state.data.summary.averageReviewRounds.toFixed(1)} avg / run`
                      : 'No runs'}
                  </span>
                </button>
              </section>

              {state.data.scorecard?.proposal && (
                <RoutingProposalHighlight
                  proposal={state.data.scorecard.proposal}
                  swap={swap}
                  query={query}
                  onReviewProposal={() => updateQuery({ view: 'proposal', sub: null })}
                  onCompareModels={() => updateQuery({ view: 'scorecard', sub: 'compare' })}
                />
              )}

              <section className="reports-runs-strip" aria-label="Runs in scope">
                <div className="split">
                  <h2>Runs in scope</h2>
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => updateQuery({ view: 'runs', sub: 'list' })}
                  >
                    View full Runs &amp; Usage
                  </button>
                </div>
                {state.data.runs.length === 0 ? (
                  <p className="inset">No Run reports matched the selected project filter.</p>
                ) : (
                  <div className="reports-run-list">
                    {state.data.runs.map((run) => (
                      <button
                        key={run.runKey}
                        type="button"
                        className={`reports-run-row${selectedRun?.runKey === run.runKey ? ' is-selected' : ''}`}
                        aria-label={`Inspect run ${run.runKey}`}
                        onClick={() => inspectRun(run.runKey)}
                      >
                        <div className="reports-run-row-main">
                          <div className="reports-inline-meta">
                            <strong className="mono">{run.runKey}</strong>
                            <Badge tone="accent"><span className="mono">{run.projectKey}</span></Badge>
                            <StatusLabel status={outcomeStatusLabel(run.outcome)} />
                            {run.riskLabel && <Badge tone="warning">{run.riskLabel}</Badge>}
                          </div>
                          <span className="reports-run-row-title muted">
                            {run.pullRequest
                              ? `PR #${run.pullRequest.number}: ${run.pullRequest.title}`
                              : 'No pull request recorded'}
                          </span>
                        </div>
                        <div className="reports-run-row-metrics mono">
                          <span className="muted">{formatReportDuration(run.humanWaitingTimeMs)} wait</span>
                          <span className="muted">{formatReportTokens(run.tokens.totalTokens)}</span>
                          <strong>{formatReportUsd(run.costMicros)}</strong>
                          <Icon name="chevron" />
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </section>

              {state.data.scorecard && (
                <section className="reports-snapshot-disclosure">
                  <button
                    type="button"
                    className="reports-disclosure-trigger"
                    aria-expanded={snapshotOpen}
                    onClick={() => setSnapshotOpen((open) => !open)}
                  >
                    <Icon name="chevron" />
                    <span>Snapshot &amp; shadow routing metadata</span>
                  </button>
                  {snapshotOpen && (
                    <dl className="card reports-snapshot-grid">
                      <div>
                        <dt>Scorecard generated</dt>
                        <dd className="mono">{formatDisplayTime(state.data.scorecard.generatedAt)}</dd>
                        <dd className="muted">By {state.data.scorecard.generatedBy}</dd>
                      </div>
                      <div>
                        <dt>Scorecard coverage</dt>
                        <dd className="mono">
                          {state.data.scorecard.totals.runCount} runs · {state.data.scorecard.totals.mergedPullRequests} merged PRs
                        </dd>
                        <dd className="muted">
                          {state.data.scorecard.totals.excludedSimulatedRuns} simulated runs excluded
                        </dd>
                      </div>
                      <div>
                        <dt>Shadow agreement</dt>
                        {state.data.scorecard.stage1Agreement.some((item) => item.evaluators.length > 0) ? (
                          state.data.scorecard.stage1Agreement.flatMap((item) => item.evaluators.map((ev) => (
                            <div key={`${item.decisionPoint}:${ev.evaluator}:${ev.evaluatorVersion}`}>
                              <dd className="mono">{item.decisionPoint} ({ev.evaluator})</dd>
                              <dd className={ev.meetsThreshold ? 'reports-tone-success' : 'reports-tone-warning'}>
                                {ev.agreed}/{ev.compared} ({formatReportPercent(ev.agreementRate)})
                                {ev.meetsThreshold ? ' — meets threshold' : ' — below threshold'}
                              </dd>
                            </div>
                          )))
                        ) : (
                          <dd className="muted">No shadow agreement records</dd>
                        )}
                      </div>
                    </dl>
                  )}
                </section>
              )}
            </div>
          )}

          {activeView === 'runs' && (
            <div className="reports-subview">
              <div className="reports-subview-header">
                <div>
                  <h2>Runs &amp; usage</h2>
                  <p>
                    {state.data.runs.length} run{state.data.runs.length === 1 ? '' : 's'} sorted by highest cost · Select any run to open its PR evidence and step breakdown.
                  </p>
                </div>
                <div className="reports-subtablist" role="tablist" onKeyDown={onTabKeyDown} aria-label="Runs and usage views">
                  {(
                    [
                      { id: 'list', label: 'All runs' },
                      { id: 'roles', label: 'Usage by role' },
                      { id: 'models', label: 'Usage by model' },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      {...tabProps('reports-runs', tab.id, runsSubTab === tab.id)}
                      className={`reports-subtab${runsSubTab === tab.id ? ' is-active' : ''}`}
                      onClick={() => updateQuery({ view: 'runs', sub: tab.id })}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              <TabPanel group="reports-runs" tab={runsSubTab}>
              {runsSubTab === 'list' && (
                <EvidenceCard icon="document" title="Task statistics & Run reports">
                  <DataTable
                    ariaLabel="Run reports table"
                    columns={runColumns}
                    rows={state.data.runs}
                    rowKey={(row) => row.runKey}
                    highlightRow={(row) => row.runKey === selectedRun?.runKey}
                    emptyTitle="No matching Runs"
                    emptyBody="No Run reports matched the selected project filter."
                  />
                </EvidenceCard>
              )}

              {runsSubTab === 'roles' && (
                <EvidenceCard icon="filter" title="Usage by role">
                  <DataTable
                    ariaLabel="Usage grouped by role"
                    caption="Cost and token distribution aggregated by agent role across filtered Runs."
                    columns={usageColumns('Role', state.data.summary.totalCostMicros)}
                    rows={state.data.usageByRole}
                    rowKey={(row) => row.key}
                    emptyTitle="No role usage"
                    emptyBody="No usage records matched this filter."
                  />
                </EvidenceCard>
              )}

              {runsSubTab === 'models' && (
                <EvidenceCard icon="filter" title="Usage by model">
                  <DataTable
                    ariaLabel="Usage grouped by model"
                    caption="Provider and model cost share across filtered Runs."
                    columns={usageColumns('Model', state.data.summary.totalCostMicros)}
                    rows={state.data.usageByModel}
                    rowKey={(row) => row.key}
                    emptyTitle="No model usage"
                    emptyBody="No model usage records matched this filter."
                  />
                </EvidenceCard>
              )}
              </TabPanel>
            </div>
          )}

          {activeView === 'scorecard' && (
            <div className="reports-subview">
              <div className="reports-subview-header">
                <div>
                  <h2>
                    {state.data.scorecard
                      ? `Monthly role scorecard (${state.data.scorecard.month})`
                      : 'Monthly role scorecard'}
                  </h2>
                  {state.data.scorecard && (
                    <p>
                      Generated {formatDisplayTime(state.data.scorecard.generatedAt)} by {state.data.scorecard.generatedBy} · {state.data.scorecard.totals.runCount} runs, {state.data.scorecard.totals.mergedPullRequests} merged PRs ({state.data.scorecard.totals.excludedSimulatedRuns} simulated excluded)
                    </p>
                  )}
                </div>

                {state.data.scorecard && swap.currentRow && swap.proposedRow && (
                  <div className="reports-subtablist" role="tablist" onKeyDown={onTabKeyDown} aria-label="Scorecard views">
                    <button
                      type="button"
                      {...tabProps('reports-scorecard', 'matrix', scorecardSubTab === 'matrix')}
                      className={`reports-subtab${scorecardSubTab === 'matrix' ? ' is-active' : ''}`}
                      onClick={() => updateQuery({ view: 'scorecard', sub: 'matrix' })}
                    >
                      Performance matrix
                    </button>
                    <button
                      type="button"
                      {...tabProps('reports-scorecard', 'compare', scorecardSubTab === 'compare')}
                      className={`reports-subtab${scorecardSubTab === 'compare' ? ' is-active' : ''}`}
                      onClick={() => updateQuery({ view: 'scorecard', sub: 'compare' })}
                    >
                      {swap.currentRow.model} vs. {swap.proposedRow.model} swap
                    </button>
                  </div>
                )}
              </div>

              {state.data.scorecard && state.data.scorecard.stage1Agreement.some((item) => item.evaluators.length > 0) && (
                <div className="reports-shadow-line">
                  <span className="muted">Shadow agreement:</span>
                  {state.data.scorecard.stage1Agreement.flatMap((item) => item.evaluators.map((ev) => (
                    <span key={`${item.decisionPoint}:${ev.evaluator}:${ev.evaluatorVersion}`} className="mono">
                      {item.decisionPoint} ({ev.evaluator}) ·{' '}
                      <strong className={ev.meetsThreshold ? 'reports-tone-success' : 'reports-tone-warning'}>
                        {ev.agreed}/{ev.compared} ({formatReportPercent(ev.agreementRate)}
                        {ev.meetsThreshold ? ', meets threshold' : ', below threshold'})
                      </strong>
                    </span>
                  )))}
                </div>
              )}

              <TabPanel group="reports-scorecard" tab={scorecardSubTab} enabled={Boolean(state.data.scorecard && swap.currentRow && swap.proposedRow)}>
              {state.data.scorecard ? (
                scorecardSubTab === 'compare' && swap.currentRow && swap.proposedRow ? (
                  <ScorecardComparisonCards
                    swap={swap}
                    selectedRunKey={selectedRun?.runKey ?? null}
                    onTraceRun={inspectMatchedRun}
                    onOpenProposal={() => updateQuery({ view: 'proposal', sub: null })}
                    proposalPrNumber={state.data.scorecard.proposal?.pullRequest?.number ?? null}
                  />
                ) : (
                  <EvidenceCard
                    icon="shield"
                    title={`Monthly role scorecard (${state.data.scorecard.month})`}
                    meta={(
                      <div className="badge-row">
                        <Badge>{state.data.scorecard.totals.runCount} runs</Badge>
                        <Badge tone="success">{state.data.scorecard.totals.mergedPullRequests} merged PRs</Badge>
                      </div>
                    )}
                  >
                    <DataTable
                      ariaLabel="Monthly role performance scorecard"
                      columns={scorecardColumns}
                      rows={state.data.scorecard.rows}
                      rowKey={(row) => `${row.role}:${row.provider}:${row.model}:${row.tier}`}
                      highlightRow={(row) => row.matchedRuns.some((item) => item.runKey === selectedRun?.runKey)}
                      emptyTitle="No role scorecard rows"
                      emptyBody="No role performance records were captured for this month."
                    />
                  </EvidenceCard>
                )
              ) : (
                <p className="inset">No monthly role scorecard has been generated yet.</p>
              )}
              </TabPanel>
            </div>
          )}

          {activeView === 'proposal' && (
            <RoutingProposalWorkspace
              scorecard={state.data.scorecard}
              swap={swap}
              query={query}
            />
          )}
          </TabPanel>
        </>
      )}

      <RunEvidenceDrawer
        run={selectedRun}
        query={query}
        subTab={inspectorSubTab}
        onSubTabChange={(inspector) => updateQuery({ inspector })}
        onClose={() => updateQuery({ run: null, inspector: null })}
      />
    </main>
  );
}
