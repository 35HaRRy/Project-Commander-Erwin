import { useEffect, useState } from 'react';
import {
  fixtureRunReportsScorecards,
  formatReportDuration,
  formatReportPercent,
  formatReportTokens,
  formatReportUsd,
  isReportsSnapshotStale,
  reportsFixtureModeCopy,
  type DashboardReportsFixtureMode,
  type DashboardReportsPayload,
  type DashboardRunReportSummary,
  type DashboardRunStepUsageSummary,
  type DashboardScorecardMatchedRun,
  type DashboardScorecardRowView,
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

type LoadState<T> =
  | { status: 'loading'; data: null; error: null }
  | { status: 'ready'; data: T; error: null }
  | { status: 'error'; data: null; error: string };

function loadingState<T>(): LoadState<T> {
  return { status: 'loading', data: null, error: null };
}

function withQueryParam(path: string, query: URLSearchParams, keepKeys: readonly string[]): string {
  const next = new URLSearchParams();
  for (const key of keepKeys) {
    const value = query.get(key);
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

function stepColumns(): readonly DataTableColumn<DashboardRunStepUsageSummary>[] {
  return [
    {
      key: 'step',
      header: 'Step',
      mono: true,
      render: (row) => `${row.stepNumber}. ${row.step}`,
    },
    {
      key: 'role',
      header: 'Role',
      render: (row) => <Badge>{row.role}</Badge>,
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
      render: (row) => formatReportDuration(row.durationMs),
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

function bucketColumns(entityHeader: string): readonly DataTableColumn<GroupingBucket>[] {
  return [
    {
      key: 'key',
      header: entityHeader,
      mono: true,
      render: (row) => row.key,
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

export function RunReportsPage({
  query,
  navigate,
}: {
  query: URLSearchParams;
  navigate: (path: string, query?: URLSearchParams) => void;
}) {
  const project = query.get('project') ?? '';
  const month = query.get('month') ?? '';
  const fixture = query.get('fixture');
  const [state, setState] = useState<LoadState<DashboardReportsPayload>>(() => loadingState<DashboardReportsPayload>());
  const [reloadIndex, setReloadIndex] = useState(0);
  const [selectedRunKey, setSelectedRunKey] = useState<string | null>(() => query.get('run'));
  const [nowMs, setNowMs] = useState(() => Date.now());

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
    if (state.status !== 'ready') return;
    const runs = state.data.runs;
    if (runs.length === 0) {
      setSelectedRunKey(null);
      return;
    }
    if (!selectedRunKey || !runs.some((run) => run.runKey === selectedRunKey)) {
      setSelectedRunKey(runs[0].runKey);
    }
  }, [state, selectedRunKey]);

  useEffect(() => {
    if (fixture) return;
    const interval = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(interval);
  }, [fixture]);

  const updateFilter = (updates: { project?: string; month?: string; run?: string | null }) => {
    const next = new URLSearchParams(query);
    if (updates.project !== undefined) {
      if (updates.project) next.set('project', updates.project);
      else next.delete('project');
    }
    if (updates.month !== undefined) {
      if (updates.month) next.set('month', updates.month);
      else next.delete('month');
    }
    if (updates.run !== undefined) {
      if (updates.run) next.set('run', updates.run);
      else next.delete('run');
    }
    navigate('/dashboard/reports', next);
  };

  const inspectMatchedRun = (matched: DashboardScorecardMatchedRun) => {
    setSelectedRunKey(matched.runKey);
    if (!matched.inCurrentFilter && project) {
      updateFilter({ project: '', run: matched.runKey });
    } else {
      updateFilter({ run: matched.runKey });
    }
    const inspector = document.getElementById('run-evidence-inspector');
    inspector?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };

  const data = state.data;
  const projects = [...new Set([...(data?.projects ?? []), ...(project ? [project] : [])])].sort();
  const isStale = state.status === 'ready' && (
    fixture === 'stale'
    || (!fixture && isReportsSnapshotStale(state.data.generatedAt, nowMs, state.data.staleThresholdMs))
  );
  const selectedRun = data?.runs.find((run) => run.runKey === selectedRunKey) ?? data?.runs[0] ?? null;

  const scorecardColumns: readonly DataTableColumn<DashboardScorecardRowView>[] = [
    {
      key: 'role',
      header: 'Role / Model',
      render: (row) => (
        <div className="report-cell-stack">
          <strong>{row.role}</strong>
          <span className="mono muted">{row.provider} / {row.model} ({row.tier})</span>
        </div>
      ),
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
      header: 'Cost / Merged PR',
      align: 'right',
      mono: true,
      render: (row) => (
        <div className="report-cell-stack report-cell-right">
          <strong>{formatReportUsd(row.costPerMergedPrMicros)}</strong>
          <span className="muted">{formatReportUsd(row.costMicros)} total</span>
        </div>
      ),
    },
    {
      key: 'ci',
      header: 'First-pass CI',
      align: 'right',
      mono: true,
      render: (row) => formatReportPercent(row.firstPassCi.rate),
    },
    {
      key: 'rework',
      header: 'Review rounds / Findings',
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
      header: 'Task / Run',
      render: (row) => (
        <div className="report-cell-stack">
          <button
            type="button"
            className="link-button mono"
            onClick={() => {
              setSelectedRunKey(row.runKey);
              updateFilter({ run: row.runKey });
            }}
          >
            {row.jiraKey} · Run {row.run}
          </button>
          <span className="muted">{row.projectKey} · {row.model ?? 'default'}{row.tier ? ` (${row.tier})` : ''}</span>
        </div>
      ),
    },
    {
      key: 'pr',
      header: 'PR evidence',
      render: (row) => row.pullRequest ? (
        <div className="report-cell-stack">
          <a href={row.pullRequest.url} target="_blank" rel="noreferrer" className="inline-link">
            PR #{row.pullRequest.number}: {row.pullRequest.title}
            <Icon name="external" />
          </a>
          <span className="mono muted">
            {row.pullRequest.filesChanged} files
            {row.pullRequest.linesAdded !== null && row.pullRequest.linesDeleted !== null
              ? ` · +${row.pullRequest.linesAdded} / -${row.pullRequest.linesDeleted}`
              : ''}
          </span>
        </div>
      ) : (
        <span className="muted">No PR</span>
      ),
    },
    {
      key: 'outcome',
      header: 'Outcome',
      render: (row) => <StatusLabel status={outcomeStatusLabel(row.outcome)} />,
    },
    {
      key: 'cost',
      header: 'Cost & Tokens',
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
      render: (row) => formatReportDuration(row.humanWaitingTimeMs),
    },
    {
      key: 'reviews',
      header: 'Review / CI',
      align: 'right',
      mono: true,
      render: (row) => `${row.reviewRounds} rev · ${row.ciRuns} CI`,
    },
  ];

  const isEmpty = state.status === 'ready' && state.data.runs.length === 0 && !state.data.scorecard;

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
            <p>Project-filtered Task statistics, PR evidence, usage, cost, and monthly role performance.</p>
          </div>
          {state.status === 'ready' && (
            <div className="snapshot-meta">
              <span className="muted">Snapshot: {formatDisplayTime(state.data.generatedAt)}</span>
              <button
                type="button"
                className="secondary-button"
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
                onClick={() => updateFilter({ project: key })}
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
                  onClick={() => updateFilter({ month: item.month })}
                >
                  {item.month}
                </button>
              ))}
            </div>
          )}
        </div>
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
            onClick={() => setReloadIndex((value) => value + 1)}
          >
            <Icon name="retry" />Refresh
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
              onClick={() => updateFilter({ project: '' })}
            >
              Show all projects
            </button>
          ) : undefined}
        />
      )}

      {state.status === 'ready' && !isEmpty && (
        <>
          <section className="budgets-kpi-grid" aria-label="Run report summary">
            <article className="card health-kpi-card">
              <span className="health-kpi-label">Total cost</span>
              <strong className="health-kpi-value mono">{formatReportUsd(state.data.summary.totalCostMicros)}</strong>
              <span className="muted">{formatReportTokens(state.data.summary.totalTokens.totalTokens)} tokens</span>
            </article>
            <article className="card health-kpi-card">
              <span className="health-kpi-label">PR outcomes</span>
              <strong className="health-kpi-value mono">{state.data.summary.mergedPrs} merged</strong>
              <span className="muted">
                {state.data.summary.totalRuns} runs · {formatReportPercent(state.data.summary.firstPassCi.rate)} first-pass CI
              </span>
            </article>
            <article className="card health-kpi-card">
              <span className="health-kpi-label">Human waiting time</span>
              <strong className="health-kpi-value mono">{formatReportDuration(state.data.summary.totalHumanWaitingMs)}</strong>
              <span className="muted">Across decision gates</span>
            </article>
            <article className="card health-kpi-card">
              <span className="health-kpi-label">Review rounds</span>
              <strong className="health-kpi-value mono">
                {state.data.runs.reduce((sum, run) => sum + run.reviewRounds, 0)}
              </strong>
              <span className="muted">
                {state.data.summary.averageReviewRounds !== null
                  ? `${state.data.summary.averageReviewRounds.toFixed(1)} avg / run`
                  : 'No runs'}
              </span>
            </article>
          </section>

          <EvidenceCard
            icon="shield"
            title={state.data.scorecard ? `Monthly role scorecard (${state.data.scorecard.month})` : 'Monthly role scorecard'}
            meta={state.data.scorecard ? (
              <div className="badge-row">
                <Badge>{state.data.scorecard.totals.runCount} runs</Badge>
                <Badge tone="success">{state.data.scorecard.totals.mergedPullRequests} merged PRs</Badge>
              </div>
            ) : undefined}
          >
            {state.data.scorecard ? (
              <>
                <DataTable
                  ariaLabel="Monthly role performance scorecard"
                  columns={scorecardColumns}
                  rows={state.data.scorecard.rows}
                  rowKey={(row) => `${row.role}:${row.provider}:${row.model}:${row.tier}`}
                  highlightRow={(row) => row.matchedRuns.some((item) => item.runKey === selectedRun?.runKey)}
                  emptyTitle="No role scorecard rows"
                  emptyBody="No role performance records were captured for this month."
                />

                {state.data.scorecard.proposal && (
                  <section className="inset routing-proposal-panel" aria-label="Proposed routing change">
                    <div className="split">
                      <div>
                        <h3>Proposed routing change</h3>
                        <p>{state.data.scorecard.proposal.summary}</p>
                      </div>
                      <Badge tone={proposalTone(state.data.scorecard.proposal.status)}>
                        {state.data.scorecard.proposal.status}
                      </Badge>
                    </div>
                    <ul className="proposal-change-list">
                      {state.data.scorecard.proposal.changes.map((change) => (
                        <li key={change.role}>
                          <div className="split">
                            <strong>{change.role}</strong>
                            <span className="mono">
                              {change.current.agent} / {change.current.model}
                              {change.proposed ? ` → ${change.proposed.agent} / ${change.proposed.model}` : ' (keep current)'}
                            </span>
                          </div>
                          {change.reasons.map((reason) => (
                            <p key={reason} className="muted">{reason}</p>
                          ))}
                        </li>
                      ))}
                    </ul>
                    <div className="card-actions">
                      {state.data.scorecard.proposal.pullRequest && (
                        <a
                          className="primary-button"
                          href={state.data.scorecard.proposal.pullRequest.url}
                          target="_blank"
                          rel="noreferrer"
                        >
                          PR #{state.data.scorecard.proposal.pullRequest.number}: {state.data.scorecard.proposal.pullRequest.title}
                          <Icon name="external" />
                        </a>
                      )}
                      <a
                        className="secondary-button"
                        href={withQueryParam(state.data.scorecard.proposal.settingsHref.split('?')[0], query, ['fixture', 'project'])}
                      >
                        Open routing settings
                        <Icon name="chevron" />
                      </a>
                    </div>
                  </section>
                )}
              </>
            ) : (
              <p className="inset">No monthly role scorecard has been generated yet.</p>
            )}
          </EvidenceCard>

          <section id="run-evidence-inspector" aria-label="Selected Run evidence">
            <EvidenceCard
              icon="pull"
              title={selectedRun ? `Run & PR evidence: ${selectedRun.jiraKey} · Run ${selectedRun.run}` : 'Run & PR evidence'}
              meta={selectedRun ? (
                <div className="badge-row">
                  <Badge tone="accent"><span className="mono">{selectedRun.projectKey}</span></Badge>
                  <StatusLabel status={outcomeStatusLabel(selectedRun.outcome)} />
                  {selectedRun.riskLabel && <Badge tone="warning">{selectedRun.riskLabel}</Badge>}
                  <a
                    className="secondary-button"
                    href={withQueryParam(selectedRun.taskDetailHref, query, ['fixture'])}
                  >
                    Open Task detail<Icon name="chevron" />
                  </a>
                </div>
              ) : undefined}
            >
              {selectedRun ? (
                <>
                  <dl className="inset run-metrics-grid">
                    <div>
                      <dt>Total cost</dt>
                      <dd className="mono"><strong>{formatReportUsd(selectedRun.costMicros)}</strong></dd>
                    </div>
                    <div>
                      <dt>Tokens</dt>
                      <dd className="mono">
                        {formatReportTokens(selectedRun.tokens.totalTokens)}
                        <span className="muted"> ({formatReportTokens(selectedRun.tokens.inputTokens)} in / {formatReportTokens(selectedRun.tokens.outputTokens)} out)</span>
                      </dd>
                    </div>
                    <div>
                      <dt>Human waiting time</dt>
                      <dd className="mono"><strong>{formatReportDuration(selectedRun.humanWaitingTimeMs)}</strong></dd>
                    </div>
                    <div>
                      <dt>Review rounds</dt>
                      <dd className="mono"><strong>{selectedRun.reviewRounds}</strong> rounds</dd>
                    </div>
                    <div>
                      <dt>CI verification</dt>
                      <dd className="mono">
                        {selectedRun.ciRuns} runs · {selectedRun.ciFailures} failures
                      </dd>
                    </div>
                    <div>
                      <dt>Run duration</dt>
                      <dd className="mono">{formatReportDuration(selectedRun.durationMs)}</dd>
                    </div>
                  </dl>

                  {selectedRun.pullRequest ? (
                    <div className="inset">
                      <p className="split">
                        <strong>PR #{selectedRun.pullRequest.number}: {selectedRun.pullRequest.title}</strong>
                        <a href={selectedRun.pullRequest.url} target="_blank" rel="noreferrer" className="inline-link">
                          GitHub<Icon name="external" />
                        </a>
                      </p>
                      <p className="muted">
                        Branch: <span className="mono">{selectedRun.pullRequest.branch}</span>
                        {' · '}Diff: <span className="mono">
                          {selectedRun.pullRequest.filesChanged} files
                          {selectedRun.pullRequest.linesAdded !== null && selectedRun.pullRequest.linesDeleted !== null
                            ? ` (+${selectedRun.pullRequest.linesAdded} / -${selectedRun.pullRequest.linesDeleted})`
                            : ''}
                        </span>
                      </p>
                      {selectedRun.pullRequest.mergedAt && (
                        <p className="muted">Merged: {formatDisplayTime(selectedRun.pullRequest.mergedAt)}</p>
                      )}
                    </div>
                  ) : (
                    <p className="inset">No pull request evidence was recorded for this Run.</p>
                  )}

                  <DataTable
                    ariaLabel={`Step usage for ${selectedRun.runKey}`}
                    caption="Per-step usage and cost"
                    columns={stepColumns()}
                    rows={selectedRun.stepUsage}
                    rowKey={(row) => `${row.stepNumber}:${row.step}:${row.role}`}
                    emptyTitle="No step usage recorded"
                    emptyBody="No per-step token or cost records were stored for this Run."
                  />
                </>
              ) : (
                <p className="inset">Select a Run from the scorecard or Run reports table to inspect its PR evidence, human waiting time, and review rounds.</p>
              )}
            </EvidenceCard>
          </section>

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

          <section className="reports-split-grid" aria-label="Usage and cost breakdowns">
            <EvidenceCard icon="filter" title="Usage by role">
              <DataTable
                ariaLabel="Usage grouped by role"
                columns={bucketColumns('Role')}
                rows={state.data.usageByRole}
                rowKey={(row) => row.key}
                emptyTitle="No role usage"
                emptyBody="No usage records matched this filter."
              />
            </EvidenceCard>
            <EvidenceCard icon="filter" title="Usage by model">
              <DataTable
                ariaLabel="Usage grouped by model"
                columns={bucketColumns('Model')}
                rows={state.data.usageByModel}
                rowKey={(row) => row.key}
                emptyTitle="No model usage"
                emptyBody="No model usage records matched this filter."
              />
            </EvidenceCard>
          </section>
        </>
      )}
    </main>
  );
}
