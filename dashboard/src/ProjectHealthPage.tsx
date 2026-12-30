import { queryValue, useQueryText, useQueryUpdater, TabPanel, tabProps, onTabKeyDown } from './navigation';
import { useEffect, useState } from 'react';
import { TASK_STATUSES, type TaskStatus } from '../../src/dashboard-baseline';
import {
  computeHealthRunsSubTabCounts,
  computeHealthVerdict,
  filterDeliveryOutcomes,
  formatRatePercent,
  healthFixtureModeCopy,
  isHealthSnapshotStale,
  sortDeliveryOutcomes,
  stalledReasonLabel,
  type DashboardDeliveryOutcomeRow,
  type DashboardHealthDecisionItem,
  type DashboardProjectHealth,
  type DashboardProjectSummary,
  type DashboardStalledRun,
  type HealthAttentionSubTab,
  type HealthProjectsSubTab,
  type HealthRunsSortKey,
  type HealthRunsSubTab,
  type HealthViewTab,
} from '../../src/dashboard-health-contract';
import { formatElapsed } from '../../src/dashboard-ui-contract';
import {
  fixtureNow,
  fixtureProjectHealth,
  readFixtureSelector,
} from './fixtures';
import {
  Badge,
  DataTable,
  EvidenceCard,
  formatDisplayTime,
  GateBadge,
  Icon,
  StateView,
  StatusLabel,
  statusTone,
  type DataTableColumn,
} from './components';
import { readProjectHealth } from './health-api';

type LoadState<T> =
  | { status: 'loading'; data: null; error: null }
  | { status: 'ready'; data: T; error: null }
  | { status: 'error'; data: null; error: string };

function loadingState<T>(): LoadState<T> {
  return { status: 'loading', data: null, error: null };
}

function buildTaskHref(taskHref: string, query: URLSearchParams): string {
  const next = new URLSearchParams();
  if (readFixtureSelector(query)) next.set('fixture', 'task');
  if (query.get('viewport')) next.set('viewport', query.get('viewport')!);
  const suffix = next.toString() ? `?${next.toString()}` : '';
  return `${taskHref}${suffix}`;
}

function outcomeTone(outcome: DashboardDeliveryOutcomeRow['outcome']): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  if (outcome === 'merged') return 'success';
  if (outcome === 'in-progress') return 'accent';
  if (outcome === 'failed' || outcome === 'rejected') return 'danger';
  return 'warning';
}

function outcomeLabel(outcome: DashboardDeliveryOutcomeRow['outcome']): string {
  if (outcome === 'in-progress') return 'In progress';
  return `${outcome.slice(0, 1).toUpperCase()}${outcome.slice(1)}`;
}

function firstPassCell(row: DashboardDeliveryOutcomeRow) {
  if (row.ciPassedFirstTime === true) {
    return (
      <div className="cell-stack">
        <Badge tone="success">First pass</Badge>
        {row.ciRuns > 0 && <small className="mono">{row.ciRuns} run · {row.ciFailures} fail</small>}
      </div>
    );
  }
  if (row.ciPassedFirstTime === false) {
    return (
      <div className="cell-stack">
        <Badge tone="warning">Retried</Badge>
        {row.ciRuns > 0 && <small className="mono">{row.ciRuns} runs · {row.ciFailures} fail</small>}
      </div>
    );
  }
  return <span className="muted">—</span>;
}

function statusSwatchClass(status: TaskStatus): string {
  const tone = statusTone(status);
  if (status === 'Waiting') return 'swatch-warning-soft';
  if (status === 'Failed') return 'swatch-danger-soft';
  return `swatch-${tone}`;
}

function DecisionItemCard({
  decision,
  query,
}: {
  decision: DashboardHealthDecisionItem;
  query: URLSearchParams;
}) {
  return (
    <article className={`health-attention-item${decision.overdue ? ' is-overdue' : ''}`}>
      <div className="health-attention-main">
        <div className="health-meta-row">
          <strong className="mono">{decision.jiraKey}</strong>
          <span className="mono muted">Run {decision.run}</span>
          <Badge><span className="mono">{decision.projectKey}</span></Badge>
          <GateBadge gate={decision.gate} />
          {decision.overdue
            ? <Badge tone="danger">Overdue</Badge>
            : <Badge tone="warning">Within SLA</Badge>}
        </div>
        <h3 className="health-attention-title">{decision.title}</h3>
        <p className="health-attention-copy">{decision.reason}</p>
        <div className="health-meta-foot mono">
          <span>Requested {formatDisplayTime(decision.requestedAt)}</span>
          <span aria-hidden="true">·</span>
          <span>
            Elapsed{' '}
            <strong className={decision.overdue ? 'tone-danger' : 'tone-soft'}>
              {formatElapsed(decision.waitingMs)}
            </strong>
          </span>
        </div>
      </div>
      <div className="health-attention-action">
        <a
          className="primary-button action-button-sm"
          href={buildTaskHref(decision.taskHref, query)}
          aria-label={`Open Task ${decision.jiraKey} run ${decision.run}`}
        >
          Open Task<Icon name="chevron" />
        </a>
      </div>
    </article>
  );
}

function StalledItemCard({
  stall,
  query,
}: {
  stall: DashboardStalledRun;
  query: URLSearchParams;
}) {
  return (
    <article className="health-attention-item is-overdue">
      <div className="health-attention-main">
        <div className="health-meta-row">
          <strong className="mono">{stall.jiraKey}</strong>
          <span className="mono muted">Run {stall.run}</span>
          <Badge><span className="mono">{stall.projectKey}</span></Badge>
          <Badge tone="danger">{stalledReasonLabel(stall.reason)}</Badge>
        </div>
        <p className="health-attention-copy is-primary">{stall.detail}</p>
        <div className="health-meta-foot mono">
          <span>{stall.workflowId}</span>
          <span aria-hidden="true">·</span>
          <span>{stall.step} ({stall.activityType})</span>
        </div>
        <div className="health-meta-foot mono">
          <span>
            Heartbeat age <strong className="tone-danger">{formatElapsed(stall.heartbeatAgeMs)}</strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>Elapsed <strong className="tone-soft">{formatElapsed(stall.elapsedMs)}</strong></span>
          <span aria-hidden="true">·</span>
          <span>Alerts {stall.alertCount}</span>
          <span aria-hidden="true">·</span>
          <span>First detected {formatDisplayTime(stall.firstDetectedAt)}</span>
        </div>
      </div>
      <div className="health-attention-action">
        <a
          className="primary-button action-button-sm"
          href={buildTaskHref(stall.taskHref, query)}
          aria-label={`Open stalled Task ${stall.jiraKey} run ${stall.run}`}
        >
          Open Task<Icon name="chevron" />
        </a>
      </div>
    </article>
  );
}

export function ProjectHealthPage({
  query,
  navigate,
}: {
  query: URLSearchParams;
  navigate: (path: string, query?: URLSearchParams) => void;
}) {
  const project = query.get('project') ?? '';
  const fixture = readFixtureSelector(query);
  const [state, setState] = useState<LoadState<DashboardProjectHealth>>(() => loadingState());
  const [reloadIndex, setReloadIndex] = useState(0);
  const [clockMs, setClockMs] = useState(() => Date.now());

  const updateUrl = useQueryUpdater('/dashboard/health', navigate);
  const [activeView, setActiveView] = queryValue<HealthViewTab>(query, 'view', 'overview', updateUrl, ['overview', 'attention', 'projects', 'runs']);
  const [attentionSubTab, setAttentionSubTab] = queryValue<HealthAttentionSubTab>(query, 'attention', 'all', updateUrl, ['all', 'decisions', 'stalls']);
  const [projectsSubTab, setProjectsSubTab] = queryValue<HealthProjectsSubTab>(query, 'projects', 'cards', updateUrl, ['cards', 'compare']);
  const [runsSubTab, setRunsSubTab] = queryValue<HealthRunsSubTab>(query, 'runs', 'all', updateUrl, ['all', 'wip', 'attention', 'completed']);
  const [runsStatusFilter, setRunsStatusFilter] = queryValue<TaskStatus | 'ALL'>(query, 'status', 'ALL', updateUrl, ['ALL', ...TASK_STATUSES]);
  const runsLatestOnly = query.get('latest') === '1';
  const setRunsLatestOnly = (value: boolean) => updateUrl('latest', value ? '1' : null);
  const [runsSearchQuery, setRunsSearchQuery] = useQueryText(query, 'runsSearch', updateUrl);
  const [runsSortKey, setRunsSortKey] = queryValue<HealthRunsSortKey>(query, 'sort', 'updated', updateUrl, ['updated', 'jiraKey', 'escalations', 'status']);
  const [hoveredStatus, setHoveredStatus] = useState<TaskStatus | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (fixture === 'loading') {
      setState(loadingState());
      return () => { cancelled = true; };
    }
    if (fixture === 'error') {
      setState({ status: 'error', data: null, error: healthFixtureModeCopy.error.body });
      return () => { cancelled = true; };
    }
    if (fixture) {
      const mode = fixture === 'empty' ? 'empty' : fixture === 'stale' ? 'stale' : 'health';
      setState({ status: 'ready', data: fixtureProjectHealth(mode, project || undefined), error: null });
      return () => { cancelled = true; };
    }
    setState(loadingState());
    readProjectHealth(project || undefined)
      .then((data) => { if (!cancelled) setState({ status: 'ready', data, error: null }); })
      .catch((error: Error) => { if (!cancelled) setState({ status: 'error', data: null, error: error.message }); });
    return () => { cancelled = true; };
  }, [fixture, project, reloadIndex]);

  const updateProject = (nextProject: string) => {
    const next = new URLSearchParams(query);
    if (nextProject) next.set('project', nextProject);
    else next.delete('project');
    navigate('/dashboard/health', next);
  };

  const data = state.data;

  useEffect(() => {
    if (fixture || !data) return;
    const generatedMs = Date.parse(data.generatedAt);
    if (!Number.isFinite(generatedMs)) return;
    const remainingMs = generatedMs + data.staleThresholdMs - Date.now();
    if (remainingMs <= 0) {
      setClockMs(Date.now());
      return;
    }
    const timer = window.setTimeout(() => setClockMs(Date.now()), remainingMs);
    return () => window.clearTimeout(timer);
  }, [fixture, data]);

  const projects = [...new Set([...(data?.projects ?? []), ...(project ? [project] : [])])].sort();
  const referenceNowMs = fixture ? Date.parse(fixtureNow) : Math.max(clockMs, Date.now());
  const stale = data
    ? fixture === 'stale' || isHealthSnapshotStale(data.generatedAt, referenceNowMs, data.staleThresholdMs)
    : false;
  const isEmpty = Boolean(
    data
    && data.taskCounts.totalTasks === 0
    && data.waitingDecisions.length === 0
    && data.stalledRuns.length === 0
    && data.deliveryOutcomes.length === 0,
  );
  const showProjectsComparison = Boolean(data && activeView === 'projects' && data.projectSummaries.length > 0);
  const showEmptyState = isEmpty && !showProjectsComparison;
  const showTabs = !showEmptyState && (state.status === 'ready' || (state.status === 'loading' && !fixture));
  const overdueDecisions = data ? data.waitingDecisions.filter((item) => item.overdue) : [];
  const verdict = data ? computeHealthVerdict(data) : null;
  const attentionTotal = data ? data.waitingDecisions.length + data.stalledRuns.length : 0;
  const runsSubTabCounts = data
    ? computeHealthRunsSubTabCounts(data.deliveryOutcomes)
    : { all: 0, wip: 0, attention: 0, completed: 0 };
  const visibleRuns = data
    ? sortDeliveryOutcomes(
      filterDeliveryOutcomes(data.deliveryOutcomes, {
        subTab: runsSubTab,
        statusFilter: runsStatusFilter,
        query: runsSearchQuery,
        latestRunOnly: runsLatestOnly,
      }),
      runsSortKey,
    )
    : [];
  const hasRunFilters = runsSubTab !== 'all' || runsStatusFilter !== 'ALL' || runsLatestOnly || runsSearchQuery.trim() !== '';

  const jumpToAttention = (subTab: HealthAttentionSubTab) => {
    setAttentionSubTab(subTab);
    setActiveView('attention');
  };

  const jumpToRuns = (options: {
    subTab?: HealthRunsSubTab;
    status?: TaskStatus | 'ALL';
    sortKey?: HealthRunsSortKey;
    latestRunOnly?: boolean;
  }) => {
    setRunsSubTab(options.subTab ?? 'all');
    setRunsStatusFilter(options.status ?? 'ALL');
    setRunsLatestOnly(Boolean(options.latestRunOnly));
    setRunsSearchQuery('');
    if (options.sortKey) {
      setRunsSortKey(options.sortKey);
    }
    setActiveView('runs');
  };

  const jumpToRunsByStatus = (status: TaskStatus | 'ALL') => {
    jumpToRuns({ subTab: 'all', status, latestRunOnly: status !== 'ALL' });
  };

  const scopeRepositories = data
    ? (project
      ? data.projectSummaries.filter((item) => item.projectKey === project)
      : data.projectSummaries
    )
      .map((item) => item.repository)
      .filter((repo): repo is string => Boolean(repo))
      .join(' · ')
    : '';

  const projectSummaryColumns: readonly DataTableColumn<DashboardProjectSummary>[] = [
    {
      key: 'project',
      header: 'Project',
      render: (row) => (
        <div className="cell-stack">
          <div className="inline-actions">
            <strong className="mono">{row.projectKey}</strong>
            {row.lifecycleStatus && <Badge tone="success">{row.lifecycleStatus}</Badge>}
            {row.intakeEnabled !== null && (
              <small>intake {row.intakeEnabled ? 'enabled' : 'paused'}</small>
            )}
          </div>
          <small className="mono">{row.repository ?? 'Repository unlinked'}</small>
        </div>
      ),
    },
    { key: 'wip', header: 'Active WIP', align: 'right', mono: true, render: (row) => `${row.activeWip} / ${row.totalTasks}` },
    {
      key: 'decisions',
      header: 'Decisions',
      render: (row) => (
        <div className="inline-actions">
          <span className="mono">{row.waitingDecisions}</span>
          {row.overdueDecisions > 0
            ? <Badge tone="danger">{row.overdueDecisions} overdue</Badge>
            : <Badge tone="success">0 overdue</Badge>}
        </div>
      ),
    },
    {
      key: 'stalled',
      header: 'Stalled Runs',
      render: (row) => (
        row.stalledRuns > 0
          ? <Badge tone="danger">{row.stalledRuns} stalled</Badge>
          : <Badge tone="success">Healthy</Badge>
      ),
    },
    {
      key: 'ci',
      header: 'First-pass CI',
      align: 'right',
      mono: true,
      render: (row) => (
        <div className="cell-stack align-right">
          <span>{formatRatePercent(row.deliveryRates.firstPassCi.rate)}</span>
          <small>{row.deliveryRates.firstPassCi.numerator} of {row.deliveryRates.firstPassCi.denominator}</small>
        </div>
      ),
    },
    {
      key: 'merge',
      header: 'Merge rate',
      align: 'right',
      mono: true,
      render: (row) => (
        <div className="cell-stack align-right">
          <span>{formatRatePercent(row.deliveryRates.merge.rate)}</span>
          <small>{row.deliveryRates.merge.numerator} of {row.deliveryRates.merge.denominator}</small>
        </div>
      ),
    },
    {
      key: 'escalation',
      header: 'Escalation',
      align: 'right',
      mono: true,
      render: (row) => (
        <div className="cell-stack align-right">
          <span>{formatRatePercent(row.deliveryRates.escalation.rate)}</span>
          <small>{row.deliveryRates.escalation.numerator} of {row.deliveryRates.escalation.denominator}</small>
        </div>
      ),
    },
    {
      key: 'switch',
      header: 'Scope',
      align: 'right',
      render: (row) => {
        const selected = project === row.projectKey;
        return (
          <button
            type="button"
            className={selected ? 'primary-button action-button-sm' : 'secondary-button action-button-sm'}
            onClick={() => updateProject(selected ? '' : row.projectKey)}
          >
            {selected ? 'Show all' : `Filter ${row.projectKey}`}
          </button>
        );
      },
    },
  ];

  const deliveryColumns: readonly DataTableColumn<DashboardDeliveryOutcomeRow>[] = [
    {
      key: 'task',
      header: 'Task',
      render: (row) => (
        <div className="cell-stack">
          <strong className="mono">{row.jiraKey}</strong>
          <small>Run {row.run}{row.currentStep ? ` · ${row.currentStep}` : ''}</small>
        </div>
      ),
    },
    { key: 'project', header: 'Project', render: (row) => <Badge><span className="mono">{row.projectKey}</span></Badge> },
    { key: 'status', header: 'Status', render: (row) => <StatusLabel status={row.status} /> },
    { key: 'ci', header: 'First-pass CI', render: (row) => firstPassCell(row) },
    { key: 'outcome', header: 'Outcome', render: (row) => <Badge tone={outcomeTone(row.outcome)}>{outcomeLabel(row.outcome)}</Badge> },
    {
      key: 'escalations',
      header: 'Escalations',
      align: 'right',
      render: (row) => (
        row.escalationCount > 0
          ? <Badge tone="warning">{row.escalationCount}</Badge>
          : <span className="mono muted">0</span>
      ),
    },
    {
      key: 'pr',
      header: 'PR',
      render: (row) => (
        row.pullRequestNumber
          ? (
            <div className="cell-stack">
              <span className="mono">#{row.pullRequestNumber}</span>
              {row.pullRequestTitle && <small>{row.pullRequestTitle}</small>}
            </div>
          )
          : <span className="muted">—</span>
      ),
    },
    {
      key: 'action',
      header: 'Action',
      align: 'right',
      render: (row) => (
        <a
          className="secondary-button action-button-sm"
          href={buildTaskHref(row.taskHref, query)}
          aria-label={`Inspect Task ${row.jiraKey} run ${row.run}`}
        >
          Open Task<Icon name="chevron" />
        </a>
      ),
    },
  ];

  const totalForBar = Math.max(1, data?.taskCounts.totalTasks ?? 1);

  const viewTabs: ReadonlyArray<{ id: HealthViewTab; label: string; count?: number; urgent?: boolean }> = [
    { id: 'overview', label: 'Overview' },
    {
      id: 'attention',
      label: 'Attention',
      count: attentionTotal,
      urgent: overdueDecisions.length > 0 || (data?.stalledRuns.length ?? 0) > 0,
    },
    { id: 'projects', label: 'Projects', count: data?.projectSummaries.length ?? projects.length },
    { id: 'runs', label: 'Runs', count: data?.deliveryOutcomes.length ?? 0 },
  ];

  const kpiItems = data ? [
    {
      label: 'Active WIP',
      value: String(data.taskCounts.activeWip),
      subtext: `${data.taskCounts.totalTasks} Tasks across ${data.taskCounts.totalRuns} Runs`,
      alert: false,
      subTone: 'muted' as const,
      onClick: () => jumpToRunsByStatus('ALL'),
    },
    {
      label: 'Waiting decisions',
      value: String(data.waitingDecisions.length),
      subtext: overdueDecisions.length > 0 ? `${overdueDecisions.length} overdue (≥ 24h)` : 'None overdue',
      alert: overdueDecisions.length > 0,
      subTone: overdueDecisions.length > 0 ? ('danger' as const) : ('success' as const),
      onClick: () => jumpToAttention('decisions'),
    },
    {
      label: 'Stalled workflows',
      value: String(data.stalledRuns.length),
      subtext: data.stalledRuns.length > 0 ? 'Needs attention' : 'No active stalls',
      alert: data.stalledRuns.length > 0,
      subTone: data.stalledRuns.length > 0 ? ('danger' as const) : ('success' as const),
      onClick: () => jumpToAttention('stalls'),
    },
    {
      label: 'First-pass CI',
      value: formatRatePercent(data.deliveryRates.firstPassCi.rate),
      subtext: `${data.deliveryRates.firstPassCi.numerator} of ${data.deliveryRates.firstPassCi.denominator} verified Runs`,
      alert: false,
      subTone: 'muted' as const,
      onClick: () => jumpToRuns({ subTab: 'all', status: 'ALL' }),
    },
    {
      label: 'Merge rate',
      value: formatRatePercent(data.deliveryRates.merge.rate),
      subtext: `${data.deliveryRates.merge.numerator} of ${data.deliveryRates.merge.denominator} completed Runs`,
      alert: false,
      subTone: 'muted' as const,
      onClick: () => jumpToRuns({ subTab: 'completed', status: 'ALL' }),
    },
    {
      label: 'Escalation rate',
      value: formatRatePercent(data.deliveryRates.escalation.rate),
      subtext: `${data.deliveryRates.escalation.numerator} of ${data.deliveryRates.escalation.denominator} total Runs`,
      alert: false,
      subTone: 'muted' as const,
      onClick: () => jumpToRuns({ subTab: 'all', status: 'ALL', sortKey: 'escalations' }),
    },
  ] : [];

  return (
    <main className="page health-page">
      <header className="health-hero">
        <div className="health-hero-copy">
          <div className="health-eyebrow">
            {verdict && (
              <>
                <span className={`health-verdict-label tone-${verdict.tone}`}>{verdict.label}</span>
                <span aria-hidden="true">·</span>
              </>
            )}
            <span className="mono">{project || 'All projects'}</span>
            {scopeRepositories && (
              <>
                <span aria-hidden="true">·</span>
                <span className="mono health-repo-list">{scopeRepositories}</span>
              </>
            )}
            {data && (
              <>
                <span aria-hidden="true">·</span>
                <span>Snapshot updated {formatDisplayTime(data.generatedAt)}</span>
              </>
            )}
          </div>
          <h1>Project health &amp; WIP</h1>
          <p className="health-hero-headline">
            {verdict && !isEmpty
              ? <><strong>{verdict.headline}</strong> — {verdict.detail}</>
              : 'Monitor active work in progress, overdue decisions, stalled workflows, and delivery rates.'}
          </p>
        </div>

        <div className="health-hero-controls">
          {projects.length <= 5 ? (
            <div className="health-segmented" role="group" aria-label="Project scope">
              <button
                type="button"
                aria-pressed={project === ''}
                className={project === '' ? 'is-active' : undefined}
                onClick={() => updateProject('')}
              >
                All projects
              </button>
              {projects.map((item) => (
                <button
                  key={item}
                  type="button"
                  aria-pressed={project === item}
                  className={`mono${project === item ? ' is-active' : ''}`}
                  onClick={() => updateProject(item)}
                >
                  {item}
                </button>
              ))}
            </div>
          ) : (
            <label className="project-filter">
              <Icon name="filter" />
              <span>Project</span>
              <select aria-label="Project" value={project} onChange={(event) => updateProject(event.target.value)}>
                <option value="">All projects</option>
                {projects.map((item) => <option key={item} value={item}>{item}</option>)}
              </select>
            </label>
          )}
          <button
            type="button"
            className="secondary-button action-button-sm"
            aria-label="Refresh project health"
            onClick={() => setReloadIndex((value) => value + 1)}
          >
            <Icon name="retry" />Refresh
          </button>
        </div>
      </header>

      {showTabs && (
        <div className="health-view-bar">
          <div className="health-tablist" role="tablist" onKeyDown={onTabKeyDown} aria-label="Project health views">
            {viewTabs.map((tab) => {
              const selected = activeView === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  {...tabProps('health-view', tab.id, selected)}
                  className={`health-tab${selected ? ' is-active' : ''}`}
                  onClick={() => setActiveView(tab.id)}
                >
                  <span>{tab.label}</span>
                  {tab.count !== undefined && (
                    <span className={`health-tab-count mono${tab.urgent ? ' is-urgent' : ''}`}>
                      {tab.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          <div className="health-view-actions">
            {activeView !== 'attention' && attentionTotal > 0 && (
              <button
                type="button"
                className="secondary-button action-button-sm"
                onClick={() => jumpToAttention('all')}
              >
                Open Attention queue<Icon name="chevron" />
              </button>
            )}
            {activeView !== 'projects' && data && data.projectSummaries.length > 1 && (
              <button
                type="button"
                className="secondary-button action-button-sm"
                onClick={() => setActiveView('projects')}
              >
                Compare projects
              </button>
            )}
          </div>
        </div>
      )}

      <TabPanel group="health-view" tab={activeView} enabled={showTabs}>
      {state.status === 'loading' && (
        <StateView kind="loading" title={healthFixtureModeCopy.loading.title} body={healthFixtureModeCopy.loading.body} />
      )}

      {state.status === 'error' && (
        <StateView
          kind="error"
          title={healthFixtureModeCopy.error.title}
          body={state.error}
          action={(
            <button type="button" className="primary-button" onClick={() => setReloadIndex((value) => value + 1)}>
              <Icon name="retry" />Retry
            </button>
          )}
        />
      )}

      {state.status === 'ready' && data && stale && (
        <section className="outcome health-stale-banner" role="status" aria-live="polite">
          <Icon name="alert" />
          <div className="health-stale-body">
            <strong>{healthFixtureModeCopy.stale.title}</strong>
            <p>
              {healthFixtureModeCopy.stale.body} Last snapshot: {formatDisplayTime(data.generatedAt)}.
            </p>
          </div>
          <button
            type="button"
            className="secondary-button action-button-sm"
            aria-label="Refresh project health"
            onClick={() => setReloadIndex((value) => value + 1)}
          >
            <Icon name="retry" />Refresh
          </button>
        </section>
      )}

      {state.status === 'ready' && data && showEmptyState && (
        <StateView
          kind="empty"
          title={healthFixtureModeCopy.empty.title}
          body={healthFixtureModeCopy.empty.body}
          action={project ? (
            <button type="button" className="primary-button" onClick={() => updateProject('')}>
              Show all projects
            </button>
          ) : undefined}
        />
      )}

      {state.status === 'ready' && data && !isEmpty && activeView === 'overview' && (
        <>
          <section className="health-kpi-strip" role="group" aria-label="Project health summary">
            {kpiItems.map((item) => (
              <button
                key={item.label}
                type="button"
                className={`health-kpi-cell${item.alert ? ' is-alert' : ''}`}
                onClick={item.onClick}
              >
                <span className="health-kpi-label">{item.label}</span>
                <strong className="health-kpi-value mono">{item.value}</strong>
                <span className={`health-kpi-sub mono tone-${item.subTone}`}>{item.subtext}</span>
              </button>
            ))}
          </section>

          <section className="card health-status-card" aria-label="Task status breakdown">
            <div className="health-status-head">
              <div>
                <h2>Task status breakdown</h2>
                <p>Select any status to filter Delivery outcomes &amp; Runs.</p>
              </div>
              {hoveredStatus ? (
                <div className="health-status-focus mono">
                  {hoveredStatus}: <strong>{data.taskCounts.byStatus[hoveredStatus]}</strong> (
                  {Math.round((data.taskCounts.byStatus[hoveredStatus] / totalForBar) * 100)}%)
                </div>
              ) : (
                <button
                  type="button"
                  className="health-inline-link"
                  onClick={() => jumpToRunsByStatus('ALL')}
                >
                  Browse all {data.taskCounts.totalRuns} Runs
                </button>
              )}
            </div>

            <div
              className="health-status-bar"
              role="group"
              aria-label={TASK_STATUSES.map((s) => `${s}: ${data.taskCounts.byStatus[s]}`).join(', ')}
            >
              {TASK_STATUSES.map((status) => {
                const count = data.taskCounts.byStatus[status];
                if (count === 0) return null;
                const pct = (count / totalForBar) * 100;
                const dimmed = hoveredStatus !== null && hoveredStatus !== status;
                return (
                  <button
                    key={status}
                    type="button"
                    aria-label={`${status}: ${count}`}
                    title={`${status}: ${count}`}
                    style={{ width: `${pct}%` }}
                    className={`health-bar-seg ${statusSwatchClass(status)}${dimmed ? ' is-dimmed' : ''}`}
                    onMouseEnter={() => setHoveredStatus(status)}
                    onMouseLeave={() => setHoveredStatus(null)}
                    onFocus={() => setHoveredStatus(status)}
                    onBlur={() => setHoveredStatus(null)}
                    onClick={() => jumpToRunsByStatus(status)}
                  />
                );
              })}
            </div>

            <div className="health-status-index" role="group" aria-label="Task status filters">
              {TASK_STATUSES.map((status) => {
                const count = data.taskCounts.byStatus[status];
                return (
                  <button
                    key={status}
                    type="button"
                    className={`health-status-pill${count === 0 ? ' is-zero' : ''}`}
                    onMouseEnter={() => setHoveredStatus(status)}
                    onMouseLeave={() => setHoveredStatus(null)}
                    onClick={() => jumpToRunsByStatus(status)}
                  >
                    <span className="health-status-pill-label">
                      <span className={`health-status-dot ${statusSwatchClass(status)}`} aria-hidden="true" />
                      <span>{status}</span>
                    </span>
                    <strong className="mono">{count}</strong>
                  </button>
                );
              })}
            </div>
          </section>

          <section className="health-attention-grid" aria-label="Immediate attention triage">
            <EvidenceCard
              icon="clock"
              title="Waiting & overdue human decisions"
              meta={
                overdueDecisions.length > 0
                  ? <Badge tone="danger">{overdueDecisions.length} overdue</Badge>
                  : <Badge tone="success">On track</Badge>
              }
            >
              {data.waitingDecisions.length === 0 ? (
                <div className="health-empty-inline">
                  <Icon name="check" />
                  <span>No waiting decisions in this project scope.</span>
                </div>
              ) : (
                <div className="health-attention-list">
                  {data.waitingDecisions.map((decision) => (
                    <DecisionItemCard
                      key={`${decision.jiraKey}-${decision.run}-${decision.gate}`}
                      decision={decision}
                      query={query}
                    />
                  ))}
                </div>
              )}
            </EvidenceCard>

            <EvidenceCard
              icon="alert"
              title="Stalled workflows"
              meta={
                data.stalledRuns.length > 0
                  ? <Badge tone="danger">{data.stalledRuns.length} active</Badge>
                  : <Badge tone="success">0 active</Badge>
              }
            >
              {data.stalledRuns.length === 0 ? (
                <div className="health-empty-inline">
                  <Icon name="check" />
                  <div>
                    <strong>No stalled workflows</strong>
                    <p>All active workflows in this scope are reporting healthy heartbeats.</p>
                  </div>
                </div>
              ) : (
                <div className="health-attention-list">
                  {data.stalledRuns.map((stall) => (
                    <StalledItemCard key={stall.incidentId} stall={stall} query={query} />
                  ))}
                </div>
              )}
            </EvidenceCard>
          </section>

          {data.projectSummaries.length > 1 && (
            <EvidenceCard
              icon="shield"
              title="Projects overview"
              meta={(
                <div className="inline-actions">
                  <span className="muted">{data.projectSummaries.length} projects</span>
                  <button
                    type="button"
                    className="secondary-button action-button-sm"
                    onClick={() => setActiveView('projects')}
                  >
                    Expand
                  </button>
                </div>
              )}
            >
              <DataTable
                ariaLabel="Projects overview"
                columns={projectSummaryColumns}
                rows={data.projectSummaries}
                rowKey={(row) => row.projectKey}
                highlightRow={(row) => project === row.projectKey}
                emptyTitle="No projects found"
                emptyBody="Register a project or start a Task Run to see project summaries."
              />
            </EvidenceCard>
          )}

          <EvidenceCard
            icon="pull"
            title="Delivery outcomes & Runs"
            meta={(
              <div className="inline-actions">
                <span className="muted">{data.deliveryOutcomes.length} Runs</span>
                <button
                  type="button"
                  className="secondary-button action-button-sm"
                  onClick={() => setActiveView('runs')}
                >
                  Filter &amp; sort
                </button>
              </div>
            )}
          >
            <DataTable
              ariaLabel="Delivery outcomes and Runs"
              columns={deliveryColumns}
              rows={data.deliveryOutcomes}
              rowKey={(row) => `${row.jiraKey}-${row.run}`}
              highlightRow={(row) => row.status === 'Blocked' || row.status === 'Failed'}
              emptyTitle="No delivery outcomes yet"
              emptyBody="No Task Runs have been recorded for this project scope."
            />
          </EvidenceCard>
        </>
      )}

      {state.status === 'ready' && data && !isEmpty && activeView === 'attention' && (
        <section className="health-subview" aria-label="Attention queue">
          <div className="health-subview-header">
            <div>
              <h2>Attention queue</h2>
              <p>Human approvals awaiting decision (overdue &ge; 24h) and stalled heartbeat incidents.</p>
            </div>
            <div className="health-tablist" role="tablist" onKeyDown={onTabKeyDown} aria-label="Attention queue categories">
              {(
                [
                  { id: 'all', label: 'All items', count: attentionTotal, urgent: overdueDecisions.length > 0 || data.stalledRuns.length > 0 },
                  { id: 'decisions', label: 'Decisions', count: data.waitingDecisions.length, urgent: overdueDecisions.length > 0 },
                  { id: 'stalls', label: 'Stalled', count: data.stalledRuns.length, urgent: data.stalledRuns.length > 0 },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  {...tabProps('health-attention', tab.id, attentionSubTab === tab.id)}
                  className={`health-tab${attentionSubTab === tab.id ? ' is-active' : ''}`}
                  onClick={() => setAttentionSubTab(tab.id)}
                >
                  <span>{tab.label}</span>
                  <span className={`health-tab-count mono${tab.urgent ? ' is-urgent' : ''}`}>{tab.count}</span>
                </button>
              ))}
            </div>
          </div>

          <TabPanel group="health-attention" tab={attentionSubTab}>
          {(attentionSubTab === 'all' || attentionSubTab === 'decisions') && (
            <EvidenceCard
              icon="clock"
              title="Waiting & overdue human decisions"
              meta={<span className="mono muted">{overdueDecisions.length} overdue · {data.waitingDecisions.length} total</span>}
            >
              {data.waitingDecisions.length === 0 ? (
                <div className="health-empty-inline">
                  <Icon name="check" />
                  <span>No waiting human decisions in this project scope.</span>
                </div>
              ) : (
                <div className="health-attention-list">
                  {data.waitingDecisions.map((decision) => (
                    <DecisionItemCard
                      key={`${decision.jiraKey}-${decision.run}-${decision.gate}`}
                      decision={decision}
                      query={query}
                    />
                  ))}
                </div>
              )}
            </EvidenceCard>
          )}

          {(attentionSubTab === 'all' || attentionSubTab === 'stalls') && (
            <EvidenceCard
              icon="alert"
              title="Stalled workflows"
              meta={
                data.stalledRuns.length > 0
                  ? <Badge tone="danger">Needs attention</Badge>
                  : <Badge tone="success">Healthy</Badge>
              }
            >
              {data.stalledRuns.length === 0 ? (
                <div className="health-empty-inline">
                  <Icon name="check" />
                  <div>
                    <strong>No stalled workflows</strong>
                    <p>All active workflows in this scope are reporting healthy heartbeats.</p>
                  </div>
                </div>
              ) : (
                <div className="health-attention-list">
                  {data.stalledRuns.map((stall) => (
                    <StalledItemCard key={stall.incidentId} stall={stall} query={query} />
                  ))}
                </div>
              )}
            </EvidenceCard>
          )}
          </TabPanel>
        </section>
      )}

      {state.status === 'ready' && data && (!isEmpty || showProjectsComparison) && activeView === 'projects' && (
        <section className="health-subview" aria-label="Projects overview">
          <div className="health-subview-header">
            <div>
              <h2>Projects overview</h2>
              <p>Cross-project WIP, attention flags, and delivery rate comparison.</p>
            </div>
            <div className="inline-actions">
              {project && (
                <button
                  type="button"
                  className="secondary-button action-button-sm"
                  onClick={() => updateProject('')}
                >
                  Show all
                </button>
              )}
              <div className="health-tablist" role="tablist" onKeyDown={onTabKeyDown} aria-label="Projects view mode">
                <button
                  type="button"
                  {...tabProps('health-projects', 'cards', projectsSubTab === 'cards')}
                  className={`health-tab${projectsSubTab === 'cards' ? ' is-active' : ''}`}
                  onClick={() => setProjectsSubTab('cards')}
                >
                  Cards
                </button>
                <button
                  type="button"
                  {...tabProps('health-projects', 'compare', projectsSubTab === 'compare')}
                  className={`health-tab${projectsSubTab === 'compare' ? ' is-active' : ''}`}
                  onClick={() => setProjectsSubTab('compare')}
                >
                  Compare table
                </button>
              </div>
            </div>
          </div>

          <TabPanel group="health-projects" tab={projectsSubTab}>
          {projectsSubTab === 'cards' ? (
            <div className="health-projects-grid">
              {data.projectSummaries.map((row) => {
                const selected = project === row.projectKey;
                return (
                  <article key={row.projectKey} className={`card health-project-card${selected ? ' is-selected' : ''}`}>
                    <div className="health-project-head">
                      <div>
                        <div className="health-meta-row">
                          <strong className="mono health-project-key">{row.projectKey}</strong>
                          {row.lifecycleStatus && <Badge tone="success">{row.lifecycleStatus}</Badge>}
                          {row.intakeEnabled !== null && (
                            <span className="muted">intake {row.intakeEnabled ? 'enabled' : 'paused'}</span>
                          )}
                        </div>
                        <div className="mono muted">{row.repository ?? 'Repository unlinked'}</div>
                      </div>
                      <button
                        type="button"
                        className={selected ? 'primary-button action-button-sm' : 'secondary-button action-button-sm'}
                        onClick={() => updateProject(selected ? '' : row.projectKey)}
                      >
                        {selected ? 'Show all' : `Filter ${row.projectKey}`}
                      </button>
                    </div>
                    <dl className="health-project-metrics">
                      <div>
                        <dt>Active WIP</dt>
                        <dd className="mono"><strong>{row.activeWip}</strong></dd>
                        <dd className="mono muted">{row.totalTasks} Tasks</dd>
                      </div>
                      <div>
                        <dt>Waiting / Overdue</dt>
                        <dd className="mono"><strong>{row.waitingDecisions}</strong></dd>
                        <dd className={`mono ${row.overdueDecisions > 0 ? 'tone-danger' : 'tone-success'}`}>
                          {row.overdueDecisions} overdue
                        </dd>
                      </div>
                      <div>
                        <dt>Stalled</dt>
                        <dd className={`mono ${row.stalledRuns > 0 ? 'tone-danger' : 'tone-success'}`}>
                          <strong>{row.stalledRuns}</strong>
                        </dd>
                        <dd className={row.stalledRuns > 0 ? 'tone-danger' : 'tone-success'}>
                          {row.stalledRuns > 0 ? `${row.stalledRuns} stalled` : 'On track'}
                        </dd>
                      </div>
                      <div>
                        <dt>First-pass CI</dt>
                        <dd className="mono"><strong>{formatRatePercent(row.deliveryRates.firstPassCi.rate)}</strong></dd>
                        <dd className="mono muted">
                          {row.deliveryRates.firstPassCi.numerator} of {row.deliveryRates.firstPassCi.denominator}
                        </dd>
                      </div>
                      <div>
                        <dt>Merge rate</dt>
                        <dd className="mono"><strong>{formatRatePercent(row.deliveryRates.merge.rate)}</strong></dd>
                        <dd className="mono muted">
                          {row.deliveryRates.merge.numerator} of {row.deliveryRates.merge.denominator}
                        </dd>
                      </div>
                      <div>
                        <dt>Escalations</dt>
                        <dd className="mono"><strong>{formatRatePercent(row.deliveryRates.escalation.rate)}</strong></dd>
                        <dd className="mono muted">
                          {row.deliveryRates.escalation.numerator} of {row.deliveryRates.escalation.denominator}
                        </dd>
                      </div>
                    </dl>
                  </article>
                );
              })}
            </div>
          ) : (
            <EvidenceCard icon="shield" title="Project comparison" meta={<span className="muted">{data.projectSummaries.length} projects</span>}>
              <DataTable
                ariaLabel="Projects overview"
                columns={projectSummaryColumns}
                rows={data.projectSummaries}
                rowKey={(row) => row.projectKey}
                highlightRow={(row) => project === row.projectKey}
                emptyTitle="No projects found"
                emptyBody="Register a project or start a Task Run to see project summaries."
              />
            </EvidenceCard>
          )}
          </TabPanel>
        </section>
      )}

      {state.status === 'ready' && data && !isEmpty && activeView === 'runs' && (
        <section className="health-subview" aria-label="Delivery outcomes and Runs">
          <div className="health-subview-header">
            <div>
              <h2>Delivery outcomes &amp; Runs</h2>
              <p>Task execution statuses, CI pass posture, pull requests, and escalation counts.</p>
            </div>
            <div className="health-tablist" role="tablist" onKeyDown={onTabKeyDown} aria-label="Run view filter">
              {(
                [
                  { id: 'all', label: 'All', count: runsSubTabCounts.all },
                  { id: 'wip', label: 'Active WIP', count: runsSubTabCounts.wip },
                  { id: 'attention', label: 'Needs review', count: runsSubTabCounts.attention },
                  { id: 'completed', label: 'Completed', count: runsSubTabCounts.completed },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  {...tabProps('health-runs', tab.id, runsSubTab === tab.id)}
                  className={`health-tab${runsSubTab === tab.id ? ' is-active' : ''}`}
                  onClick={() => {
                    setRunsSubTab(tab.id);
                    setRunsLatestOnly(false);
                    if (runsStatusFilter !== 'ALL') setRunsStatusFilter('ALL');
                  }}
                >
                  <span>{tab.label}</span>
                  <span className="health-tab-count mono">{tab.count}</span>
                </button>
              ))}
            </div>
          </div>

          <TabPanel group="health-runs" tab={runsSubTab}>
          <div className="health-runs-toolbar">
            <input
              type="search"
              className="health-search-input"
              aria-label="Filter delivery runs"
              placeholder="Filter by key, step, or PR..."
              value={runsSearchQuery}
              onChange={(event) => setRunsSearchQuery(event.target.value)}
            />
            <div className="inline-actions">
              {runsLatestOnly && <Badge tone="accent">Latest Run per Task</Badge>}
              <select
                className="health-select"
                aria-label="Filter by status"
                value={runsStatusFilter}
                onChange={(event) => {
                  setRunsLatestOnly(false);
                  setRunsStatusFilter(event.target.value as TaskStatus | 'ALL');
                }}
              >
                <option value="ALL">All statuses</option>
                {TASK_STATUSES.map((status) => (
                  <option key={status} value={status}>{status}</option>
                ))}
              </select>
              <select
                className="health-select"
                aria-label="Sort runs"
                value={runsSortKey}
                onChange={(event) => setRunsSortKey(event.target.value as HealthRunsSortKey)}
              >
                <option value="updated">Sort: Latest updated</option>
                <option value="jiraKey">Sort: Jira key</option>
                <option value="escalations">Sort: Escalations</option>
                <option value="status">Sort: Status</option>
              </select>
              {hasRunFilters && (
                <button
                  type="button"
                  className="health-inline-link"
                  onClick={() => {
                    setRunsSubTab('all');
                    setRunsStatusFilter('ALL');
                    setRunsLatestOnly(false);
                    setRunsSearchQuery('');
                  }}
                >
                  Clear filters
                </button>
              )}
            </div>
          </div>

          <EvidenceCard
            icon="pull"
            title="Matching Runs"
            meta={<span className="muted">{visibleRuns.length} of {data.deliveryOutcomes.length}</span>}
          >
            <DataTable
              ariaLabel="Delivery outcomes and Runs"
              columns={deliveryColumns}
              rows={visibleRuns}
              rowKey={(row) => `${row.jiraKey}-${row.run}`}
              highlightRow={(row) => row.status === 'Blocked' || row.status === 'Failed'}
              emptyTitle="No matching Runs"
              emptyBody="Adjust your search, status filter, or project scope to see delivery records."
            />
          </EvidenceCard>
          </TabPanel>
        </section>
      )}
      </TabPanel>
    </main>
  );
}
