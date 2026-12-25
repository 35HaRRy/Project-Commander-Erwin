import { useEffect, useState } from 'react';
import { TASK_STATUSES } from '../../src/dashboard-baseline';
import {
  fixtureProjectHealth,
  formatRatePercent,
  healthFixtureModeCopy,
  isHealthSnapshotStale,
  stalledReasonLabel,
  type DashboardDeliveryOutcomeRow,
  type DashboardHealthDecisionItem,
  type DashboardProjectHealth,
  type DashboardProjectSummary,
  type DashboardStalledRun,
} from '../../src/dashboard-health-contract';
import { fixtureNow, formatElapsed } from '../../src/dashboard-ui-contract';
import {
  Badge,
  DataTable,
  EvidenceCard,
  formatDisplayTime,
  GateBadge,
  Icon,
  StateView,
  StatusLabel,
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
  if (query.get('fixture')) next.set('fixture', 'task');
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

function firstPassBadge(value: boolean | null) {
  if (value === true) return <Badge tone="success">First pass</Badge>;
  if (value === false) return <Badge tone="warning">Retried</Badge>;
  return <span className="muted">—</span>;
}

export function ProjectHealthPage({
  query,
  navigate,
}: {
  query: URLSearchParams;
  navigate: (path: string, query?: URLSearchParams) => void;
}) {
  const project = query.get('project') ?? '';
  const fixture = query.get('fixture');
  const [state, setState] = useState<LoadState<DashboardProjectHealth>>(() => loadingState());
  const [reloadIndex, setReloadIndex] = useState(0);
  const [clockMs, setClockMs] = useState(() => Date.now());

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
  const overdueDecisions = data ? data.waitingDecisions.filter((item) => item.overdue) : [];

  const decisionColumns: readonly DataTableColumn<DashboardHealthDecisionItem>[] = [
    {
      key: 'task',
      header: 'Task',
      render: (row) => (
        <div className="cell-stack">
          <strong className="mono">{row.jiraKey}</strong>
          <small>Run {row.run} · {row.title}</small>
        </div>
      ),
    },
    { key: 'gate', header: 'Gate', render: (row) => <GateBadge gate={row.gate} /> },
    { key: 'project', header: 'Project', render: (row) => <Badge><span className="mono">{row.projectKey}</span></Badge> },
    {
      key: 'wait',
      header: 'Elapsed wait',
      render: (row) => (
        <div className="inline-actions">
          <span className="elapsed">{formatElapsed(row.waitingMs)}</span>
          {row.overdue ? <Badge tone="danger">Overdue</Badge> : <Badge tone="warning">Within SLA</Badge>}
        </div>
      ),
    },
    { key: 'requested', header: 'Requested', render: (row) => formatDisplayTime(row.requestedAt) },
    {
      key: 'action',
      header: 'Action',
      align: 'right',
      render: (row) => (
        <a
          className="secondary-button action-button-sm"
          href={buildTaskHref(row.taskHref, query)}
          aria-label={`Open Task ${row.jiraKey} run ${row.run}`}
        >
          Open Task<Icon name="chevron" />
        </a>
      ),
    },
  ];

  const stalledColumns: readonly DataTableColumn<DashboardStalledRun>[] = [
    {
      key: 'task',
      header: 'Task',
      render: (row) => (
        <div className="cell-stack">
          <strong className="mono">{row.jiraKey}</strong>
          <small>Run {row.run} · {row.workflowId}</small>
        </div>
      ),
    },
    { key: 'project', header: 'Project', render: (row) => <Badge><span className="mono">{row.projectKey}</span></Badge> },
    {
      key: 'step',
      header: 'Step',
      render: (row) => (
        <div className="cell-stack">
          <span className="mono">{row.step}</span>
          <small>{row.activityType}</small>
        </div>
      ),
    },
    {
      key: 'reason',
      header: 'Stall reason',
      render: (row) => <Badge tone="danger">{stalledReasonLabel(row.reason)}</Badge>,
    },
    { key: 'heartbeat', header: 'Heartbeat age', render: (row) => <span className="elapsed">{formatElapsed(row.heartbeatAgeMs)}</span> },
    { key: 'elapsed', header: 'Elapsed', render: (row) => formatElapsed(row.elapsedMs) },
    { key: 'alerts', header: 'Alerts', align: 'right', mono: true, render: (row) => row.alertCount },
    {
      key: 'action',
      header: 'Action',
      align: 'right',
      render: (row) => (
        <a
          className="secondary-button action-button-sm"
          href={buildTaskHref(row.taskHref, query)}
          aria-label={`Open stalled Task ${row.jiraKey} run ${row.run}`}
        >
          Open Task<Icon name="chevron" />
        </a>
      ),
    },
  ];

  const projectSummaryColumns: readonly DataTableColumn<DashboardProjectSummary>[] = [
    {
      key: 'project',
      header: 'Project',
      render: (row) => (
        <div className="cell-stack">
          <strong className="mono">{row.projectKey}</strong>
          <small>{row.repository ?? 'Repository unlinked'}</small>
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
          {row.overdueDecisions > 0 && <Badge tone="danger">{row.overdueDecisions} overdue</Badge>}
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
    { key: 'ci', header: 'First-pass CI', align: 'right', mono: true, render: (row) => formatRatePercent(row.deliveryRates.firstPassCi.rate) },
    { key: 'merge', header: 'Merge rate', align: 'right', mono: true, render: (row) => formatRatePercent(row.deliveryRates.merge.rate) },
    { key: 'escalation', header: 'Escalation', align: 'right', mono: true, render: (row) => formatRatePercent(row.deliveryRates.escalation.rate) },
    {
      key: 'switch',
      header: 'Scope',
      align: 'right',
      render: (row) => {
        const selected = project === row.projectKey;
        return (
          <button
            type="button"
            className="secondary-button action-button-sm"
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
    { key: 'ci', header: 'First-pass CI', render: (row) => firstPassBadge(row.ciPassedFirstTime) },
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

  return (
    <main className="page health-page">
      <div className="page-header">
        <div>
          <h1>Project health &amp; WIP</h1>
          <p>
            {data
              ? `Snapshot updated ${formatDisplayTime(data.generatedAt)} · ${data.selectedProject ? `Project ${data.selectedProject}` : `${data.projects.length} projects`}`
              : 'Monitor active work in progress, overdue decisions, stalled workflows, and delivery rates.'}
          </p>
        </div>
        <div className="inline-actions">
          <label className="project-filter">
            <Icon name="filter" />
            <span>Project</span>
            <select aria-label="Project" value={project} onChange={(event) => updateProject(event.target.value)}>
              <option value="">All projects</option>
              {projects.map((item) => <option key={item} value={item}>{item}</option>)}
            </select>
          </label>
          <button
            type="button"
            className="secondary-button"
            onClick={() => setReloadIndex((value) => value + 1)}
          >
            <Icon name="retry" />Refresh
          </button>
        </div>
      </div>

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
            onClick={() => setReloadIndex((value) => value + 1)}
          >
            <Icon name="retry" />Refresh
          </button>
        </section>
      )}

      {state.status === 'ready' && data && isEmpty && (
        <StateView kind="empty" title={healthFixtureModeCopy.empty.title} body={healthFixtureModeCopy.empty.body} />
      )}

      {state.status === 'ready' && data && !isEmpty && (
        <>
          <section className="health-kpi-grid" aria-label="Project health summary">
            <article className="card health-kpi-card">
              <span className="health-kpi-label">Active WIP</span>
              <strong className="health-kpi-value mono">{data.taskCounts.activeWip}</strong>
              <p>{data.taskCounts.totalTasks} Tasks across {data.taskCounts.totalRuns} Runs</p>
            </article>
            <article className={`card health-kpi-card${overdueDecisions.length > 0 ? ' is-alert' : ''}`}>
              <span className="health-kpi-label">Waiting decisions</span>
              <strong className="health-kpi-value mono">{data.waitingDecisions.length}</strong>
              <div className="inline-actions">
                {overdueDecisions.length > 0
                  ? <Badge tone="danger">{overdueDecisions.length} overdue (&ge; 24h)</Badge>
                  : <Badge tone="success">None overdue</Badge>}
              </div>
            </article>
            <article className={`card health-kpi-card${data.stalledRuns.length > 0 ? ' is-alert' : ''}`}>
              <span className="health-kpi-label">Stalled workflows</span>
              <strong className="health-kpi-value mono">{data.stalledRuns.length}</strong>
              <div className="inline-actions">
                {data.stalledRuns.length > 0
                  ? <Badge tone="danger">Needs attention</Badge>
                  : <Badge tone="success">No active stalls</Badge>}
              </div>
            </article>
            <article className="card health-kpi-card">
              <span className="health-kpi-label">First-pass CI rate</span>
              <strong className="health-kpi-value mono">{formatRatePercent(data.deliveryRates.firstPassCi.rate)}</strong>
              <p>{data.deliveryRates.firstPassCi.numerator} of {data.deliveryRates.firstPassCi.denominator} verified Runs</p>
            </article>
            <article className="card health-kpi-card">
              <span className="health-kpi-label">Merge rate</span>
              <strong className="health-kpi-value mono">{formatRatePercent(data.deliveryRates.merge.rate)}</strong>
              <p>{data.deliveryRates.merge.numerator} of {data.deliveryRates.merge.denominator} completed Runs</p>
            </article>
            <article className="card health-kpi-card">
              <span className="health-kpi-label">Escalation rate</span>
              <strong className="health-kpi-value mono">{formatRatePercent(data.deliveryRates.escalation.rate)}</strong>
              <p>{data.deliveryRates.escalation.numerator} of {data.deliveryRates.escalation.denominator} total Runs</p>
            </article>
          </section>

          <EvidenceCard
            icon="document"
            title="Task status breakdown"
            meta={<span className="muted">{data.taskCounts.totalTasks} Tasks</span>}
          >
            <div className="status-breakdown-grid">
              {TASK_STATUSES.map((status) => (
                <div className="status-count-tile" key={status}>
                  <StatusLabel status={status} />
                  <strong className="mono">{data.taskCounts.byStatus[status]}</strong>
                </div>
              ))}
            </div>
          </EvidenceCard>

          <EvidenceCard
            icon="clock"
            title="Waiting & overdue human decisions"
            meta={
              overdueDecisions.length > 0
                ? <Badge tone="danger">{overdueDecisions.length} overdue</Badge>
                : <Badge tone="success">On track</Badge>
            }
          >
            <DataTable
              ariaLabel="Waiting and overdue human decisions"
              columns={decisionColumns}
              rows={data.waitingDecisions}
              rowKey={(row) => `${row.jiraKey}-${row.run}-${row.gate}`}
              highlightRow={(row) => row.overdue}
              emptyTitle="No waiting decisions"
              emptyBody="No Tasks in this project scope are awaiting human approval."
            />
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
            <DataTable
              ariaLabel="Stalled workflows"
              columns={stalledColumns}
              rows={data.stalledRuns}
              rowKey={(row) => row.incidentId}
              highlightRow={() => true}
              emptyTitle="No stalled workflows"
              emptyBody="All active workflows in this scope are reporting healthy heartbeats."
            />
          </EvidenceCard>

          {data.projectSummaries.length > 1 && (
            <EvidenceCard
              icon="shield"
              title="Projects overview"
              meta={<span className="muted">{data.projectSummaries.length} projects</span>}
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
            meta={<span className="muted">{data.deliveryOutcomes.length} Runs</span>}
          >
            <DataTable
              ariaLabel="Delivery outcomes and Runs"
              columns={deliveryColumns}
              rows={data.deliveryOutcomes}
              rowKey={(row) => `${row.jiraKey}-${row.run}`}
              emptyTitle="No delivery outcomes recorded"
              emptyBody="No Runs have been recorded for the selected project scope."
            />
          </EvidenceCard>
        </>
      )}
    </main>
  );
}
