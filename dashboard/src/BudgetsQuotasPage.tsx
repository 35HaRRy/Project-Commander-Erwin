import { useEffect, useState, type FormEvent } from 'react';
import {
  budgetBlockReasonLabel,
  budgetsFixtureModeCopy,
  fixtureBudgetsQuotas,
  formatPercent,
  formatTokens,
  formatUsdFromMicros,
  isBudgetsSnapshotStale,
  PACE_DECISION_OPTIONS,
  paceDecisionLabel,
  quotaSourceLabel,
  validatePaceDecisionInput,
  waitClassificationLabel,
  type DashboardBlockedReservation,
  type DashboardBudgetAccount,
  type DashboardBudgetPendingDecision,
  type DashboardBudgetsQuotas,
  type DashboardProviderQuota,
} from '../../src/dashboard-budgets-contract';
import { fixtureNow, formatElapsed } from '../../src/dashboard-ui-contract';
import type { WeeklyPaceDecision } from '../../src/provider-capacity';
import { readConfig } from './api';
import { readBudgetsQuotas, submitPaceDecision } from './budgets-api';
import {
  Badge,
  DataTable,
  EvidenceCard,
  formatDisplayTime,
  Icon,
  StateView,
  type DataTableColumn,
} from './components';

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

function accountStatusBadge(account: DashboardBudgetAccount) {
  if (account.exhausted) return <Badge tone="danger">Exhausted</Badge>;
  if (account.bufferReached) return <Badge tone="warning">Buffer reached</Badge>;
  if (account.warning) return <Badge tone="warning">Warning (&ge;80%)</Badge>;
  return <Badge tone="success">Healthy</Badge>;
}

function paceStatusBadge(provider: DashboardProviderQuota) {
  if (provider.paceStatus === 'awaiting-decision') {
    return <Badge tone="danger">Pace approval needed</Badge>;
  }
  if (provider.paceStatus === 'decided') {
    return <Badge tone="accent">Decided: {paceDecisionLabel(provider.activePaceDecision)}</Badge>;
  }
  return <Badge tone="success">Within pace</Badge>;
}

function meterWidth(used: number, limit: number): string {
  if (limit <= 0) return '0%';
  return `${Math.max(0, Math.min(100, Math.round((used / limit) * 100)))}%`;
}

export function BudgetsQuotasPage({
  query,
  navigate,
}: {
  query: URLSearchParams;
  navigate: (path: string, query?: URLSearchParams) => void;
}) {
  const project = query.get('project') ?? '';
  const fixture = query.get('fixture');
  const [state, setState] = useState<LoadState<DashboardBudgetsQuotas>>(() => loadingState());
  const [reloadIndex, setReloadIndex] = useState(0);
  const [clockMs, setClockMs] = useState(() => Date.now());
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [config, setConfig] = useState<{ supervisor: string | null; decisionToken: string | null }>({
    supervisor: null,
    decisionToken: null,
  });
  const [paceForms, setPaceForms] = useState<Record<string, { decision: WeeklyPaceDecision; actor: string; reason: string }>>({});
  const [paceFeedback, setPaceFeedback] = useState<Record<string, { tone: 'success' | 'danger'; title: string; body: string }>>({});
  const [submittingProvider, setSubmittingProvider] = useState<string | null>(null);

  useEffect(() => {
    if (fixture) return;
    let cancelled = false;
    readConfig()
      .then((next) => { if (!cancelled) setConfig(next); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [fixture]);

  useEffect(() => {
    let cancelled = false;
    if (fixture === 'loading') {
      setState(loadingState());
      return () => { cancelled = true; };
    }
    if (fixture === 'error') {
      setState({ status: 'error', data: null, error: budgetsFixtureModeCopy.error.body });
      return () => { cancelled = true; };
    }
    if (fixture) {
      const mode = fixture === 'empty' ? 'empty' : fixture === 'stale' ? 'stale' : 'budgets';
      setState({ status: 'ready', data: fixtureBudgetsQuotas(mode, project || undefined), error: null });
      return () => { cancelled = true; };
    }
    setState(loadingState());
    readBudgetsQuotas(project || undefined)
      .then((data) => { if (!cancelled) setState({ status: 'ready', data, error: null }); })
      .catch((error: Error) => { if (!cancelled) setState({ status: 'error', data: null, error: error.message }); });
    return () => { cancelled = true; };
  }, [fixture, project, reloadIndex]);

  const data = state.data;

  useEffect(() => {
    if (!data) {
      setSelectedBlockId(null);
      return;
    }
    if (data.blockedReservations.length === 0) {
      setSelectedBlockId(null);
      return;
    }
    if (!selectedBlockId || !data.blockedReservations.some((item) => item.id === selectedBlockId)) {
      setSelectedBlockId(data.blockedReservations[0].id);
    }
  }, [data, selectedBlockId]);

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

  const updateProject = (nextProject: string) => {
    const next = new URLSearchParams(query);
    if (nextProject) next.set('project', nextProject);
    else next.delete('project');
    navigate('/dashboard/budgets', next);
  };

  const projects = [...new Set([...(data?.projects ?? []), ...(project ? [project] : [])])].sort();
  const referenceNowMs = fixture ? Date.parse(fixtureNow) : Math.max(clockMs, Date.now());
  const stale = data
    ? fixture === 'stale' || isBudgetsSnapshotStale(data.generatedAt, referenceNowMs, data.staleThresholdMs)
    : false;
  const isEmpty = Boolean(
    data
    && data.budgetAccounts.length === 0
    && data.providerQuotas.length === 0
    && data.blockedReservations.length === 0
    && data.pendingDecisions.length === 0,
  );

  const selectedBlock = data?.blockedReservations.find((item) => item.id === selectedBlockId) ?? null;
  const timedWaitsCount = data ? data.blockedReservations.filter((item) => item.waitKind === 'timed-wait').length : 0;
  const approvalBlocksCount = data ? data.blockedReservations.filter((item) => item.waitKind === 'human-approval').length : 0;
  const measuredCount = data ? data.providerQuotas.filter((p) => p.quotaSource === 'provider-reading').length : 0;
  const estimatedCount = data ? data.providerQuotas.filter((p) => p.quotaSource === 'token-estimate').length : 0;

  const getPaceForm = (providerName: string) => paceForms[providerName] ?? {
    decision: 'move-to-fallback' as WeeklyPaceDecision,
    actor: config.supervisor ?? (fixture ? 'supervisor' : ''),
    reason: '',
  };

  const updatePaceForm = (
    providerName: string,
    patch: Partial<{ decision: WeeklyPaceDecision; actor: string; reason: string }>,
  ) => {
    setPaceForms((prev) => ({
      ...prev,
      [providerName]: { ...getPaceForm(providerName), ...patch },
    }));
  };

  const handlePaceSubmit = async (providerName: string, event: FormEvent) => {
    event.preventDefault();
    const form = getPaceForm(providerName);
    const validation = validatePaceDecisionInput(form);
    if (validation) {
      setPaceFeedback((prev) => ({
        ...prev,
        [providerName]: { tone: 'danger', title: 'Decision incomplete', body: validation },
      }));
      return;
    }
    if (fixture) {
      setPaceFeedback((prev) => ({
        ...prev,
        [providerName]: {
          tone: 'success',
          title: 'Synthetic fixture decision recorded',
          body: `${paceDecisionLabel(form.decision)} selected for ${providerName} in fixture preview.`,
        },
      }));
      return;
    }
    setSubmittingProvider(providerName);
    try {
      await submitPaceDecision(
        {
          provider: providerName,
          decision: form.decision,
          actor: form.actor.trim(),
          ...(form.reason.trim() ? { reason: form.reason.trim() } : {}),
        },
        config.decisionToken,
      );
      setPaceFeedback((prev) => ({
        ...prev,
        [providerName]: {
          tone: 'success',
          title: 'Weekly pace decision recorded',
          body: `Applied "${paceDecisionLabel(form.decision)}" to ${providerName}.`,
        },
      }));
      setReloadIndex((value) => value + 1);
    } catch (error) {
      setPaceFeedback((prev) => ({
        ...prev,
        [providerName]: {
          tone: 'danger',
          title: 'Could not record pace decision',
          body: error instanceof Error ? error.message : 'Request failed',
        },
      }));
    } finally {
      setSubmittingProvider(null);
    }
  };

  const accountColumns: readonly DataTableColumn<DashboardBudgetAccount>[] = [
    {
      key: 'account',
      header: 'Budget account',
      render: (row) => (
        <div className="cell-stack">
          <div className="badge-row">
            <Badge tone={row.scope === 'global' ? 'accent' : 'neutral'}>{row.scope}</Badge>
            <strong className="mono">{row.accountId}</strong>
          </div>
          {row.parentAccountId && <small>Parent: <span className="mono">{row.parentAccountId}</span></small>}
        </div>
      ),
    },
    {
      key: 'spent',
      header: 'Monthly spent',
      align: 'right',
      render: (row) => (
        <div className="cell-stack">
          <strong className="mono">{formatUsdFromMicros(row.spentMicros)}</strong>
          <small>Sub {formatUsdFromMicros(row.subscriptionSpentMicros)} · API {formatUsdFromMicros(row.apiSpentMicros)}</small>
        </div>
      ),
    },
    {
      key: 'reserved',
      header: 'Reserved',
      align: 'right',
      render: (row) => <span className="mono">{formatUsdFromMicros(row.reservedMicros)}</span>,
    },
    {
      key: 'remaining',
      header: 'Remaining',
      align: 'right',
      render: (row) => (
        <div className="cell-stack">
          <strong className="mono">{formatUsdFromMicros(row.remainingMicros)}</strong>
          <small>of {formatUsdFromMicros(row.ceilingMicros)} ({formatPercent(row.committedMicros, row.ceilingMicros)} used)</small>
        </div>
      ),
    },
    {
      key: 'buffer',
      header: 'Buffer',
      align: 'right',
      render: (row) => (
        row.bufferPercent > 0
          ? <span className="mono">{row.bufferPercent}% ({formatUsdFromMicros(row.bufferReserveMicros)})</span>
          : <span className="muted">None</span>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (row) => accountStatusBadge(row),
    },
  ];

  const blockedColumns: readonly DataTableColumn<DashboardBlockedReservation>[] = [
    {
      key: 'task',
      header: 'Task / Step',
      render: (row) => (
        <div className="cell-stack">
          <div className="badge-row">
            <Badge><span className="mono">{row.projectKey}</span></Badge>
            <strong className="mono">{row.jiraKey}</strong>
            <span className="muted">Run {row.run}{row.stepNumber ? ` · Step ${row.stepNumber}` : ''}</span>
          </div>
          {row.step && <small className="mono">{row.step}</small>}
        </div>
      ),
    },
    {
      key: 'classification',
      header: 'Wait vs Approval',
      render: (row) => (
        <div className="cell-stack">
          <Badge tone={row.waitKind === 'human-approval' ? 'danger' : 'warning'}>
            {waitClassificationLabel(row.waitKind)}
          </Badge>
          <small>{row.source === 'budget' ? 'Budget axis' : 'Provider quota axis'}</small>
        </div>
      ),
    },
    {
      key: 'reason',
      header: 'Reason',
      render: (row) => (
        <div className="cell-stack">
          <strong>{budgetBlockReasonLabel(row.reasonCode)}</strong>
          <small>
            {row.waitKind === 'timed-wait' && row.retryAfter
              ? `Auto-resumes at ${formatDisplayTime(row.retryAfter)}`
              : row.requiredIncreaseMicros !== null
                ? `Needs +${formatUsdFromMicros(row.requiredIncreaseMicros)} approval`
                : 'Awaiting operator decision'}
          </small>
        </div>
      ),
    },
    {
      key: 'actions',
      header: 'Action',
      align: 'right',
      render: (row) => (
        <div className="inline-actions">
          <button
            type="button"
            className="secondary-button action-button-sm"
            aria-pressed={selectedBlock?.id === row.id}
            onClick={() => setSelectedBlockId(row.id)}
          >
            Inspect
          </button>
          {row.pendingDecisionHref ? (
            <a
              className="primary-button action-button-sm"
              href={row.pendingDecisionHref.startsWith('#') ? row.pendingDecisionHref : buildTaskHref(row.pendingDecisionHref, query)}
            >
              {row.pendingDecisionLabel ?? 'Open pending decision'}
            </a>
          ) : (
            <a className="secondary-button action-button-sm" href={buildTaskHref(row.taskHref, query)}>
              Open Task
            </a>
          )}
        </div>
      ),
    },
  ];

  const decisionColumns: readonly DataTableColumn<DashboardBudgetPendingDecision>[] = [
    {
      key: 'kind',
      header: 'Decision',
      render: (row) => (
        <div className="cell-stack">
          <div className="badge-row">
            <Badge tone={row.kind === 'pace-decision' ? 'warning' : 'accent'}>
              {row.kind === 'budget-approval' ? 'Budget approval' : row.kind === 'pace-decision' ? 'Weekly pace' : 'Task gate'}
            </Badge>
            <strong>{row.title}</strong>
          </div>
          <small>{row.reason}</small>
        </div>
      ),
    },
    {
      key: 'scope',
      header: 'Scope',
      render: (row) => (
        <span className="mono">
          {row.projectKey ?? (row.provider ? `provider:${row.provider}` : 'Global')}
        </span>
      ),
    },
    {
      key: 'wait',
      header: 'Waiting',
      render: (row) => <span className="elapsed">{formatElapsed(row.waitingMs)}</span>,
    },
    {
      key: 'action',
      header: 'Action',
      align: 'right',
      render: (row) => (
        <a
          className="primary-button action-button-sm"
          href={row.href.startsWith('#') ? row.href : buildTaskHref(row.href, query)}
        >
          {row.actionLabel}
          <Icon name="chevron" />
        </a>
      ),
    },
  ];

  return (
    <main className="page budgets-page">
      <header className="page-header">
        <div>
          <p className="eyebrow">Supervision controls</p>
          <h1>Budgets &amp; Provider Quotas</h1>
          <p className="lead">
            Track daily and monthly API-equivalent spend, remaining budgets, measured vs estimated provider capacity, and weekly pace for the selected project.
          </p>
        </div>
        <div className="inline-actions">
          <label className="project-filter">
            <span><Icon name="filter" />Project</span>
            <select
              aria-label="Filter budgets by project"
              value={project}
              onChange={(event) => updateProject(event.target.value)}
            >
              <option value="">All projects</option>
              {projects.map((key) => <option key={key} value={key}>{key}</option>)}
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
      </header>

      {state.status === 'loading' && (
        <StateView kind="loading" title={budgetsFixtureModeCopy.loading.title} body={budgetsFixtureModeCopy.loading.body} />
      )}

      {state.status === 'error' && (
        <StateView
          kind="error"
          title={budgetsFixtureModeCopy.error.title}
          body={state.error}
          action={
            <button type="button" className="primary-button" onClick={() => setReloadIndex((value) => value + 1)}>
              <Icon name="retry" />Retry
            </button>
          }
        />
      )}

      {state.status === 'ready' && data && stale && (
        <div className="state-banner health-stale-banner" role="status" data-testid="budgets-stale-banner">
          <Icon name="clock" />
          <div className="health-stale-body">
            <strong>{budgetsFixtureModeCopy.stale.title}</strong>
            <p>{budgetsFixtureModeCopy.stale.body} Last snapshot: {formatDisplayTime(data.generatedAt)}.</p>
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

      {state.status === 'ready' && data && isEmpty && (
        <StateView
          kind="empty"
          title={budgetsFixtureModeCopy.empty.title}
          body={budgetsFixtureModeCopy.empty.body}
          action={project ? (
            <button type="button" className="secondary-button" onClick={() => updateProject('')}>
              Show all projects
            </button>
          ) : undefined}
        />
      )}

      {state.status === 'ready' && data && !isEmpty && (
        <>
          <section className="budgets-kpi-grid" aria-label="Spend and remaining budget summary">
            <article className="card health-kpi-card" data-testid="kpi-daily-spend">
              <span className="health-kpi-label">Daily spend ({data.dayUtc})</span>
              <strong className="health-kpi-value mono">{formatUsdFromMicros(data.spendSummary.dailySpendMicros)}</strong>
              <span className="muted">
                Sub {formatUsdFromMicros(data.spendSummary.dailySubscriptionMicros)} · API {formatUsdFromMicros(data.spendSummary.dailyApiMicros)}
              </span>
            </article>

            <article className="card health-kpi-card" data-testid="kpi-monthly-spend">
              <span className="health-kpi-label">Monthly spend ({data.periodMonth})</span>
              <strong className="health-kpi-value mono">{formatUsdFromMicros(data.spendSummary.monthlySpendMicros)}</strong>
              <span className="muted">
                Sub {formatUsdFromMicros(data.spendSummary.monthlySubscriptionMicros)} · API {formatUsdFromMicros(data.spendSummary.monthlyApiMicros)}
              </span>
            </article>

            <article className={`card health-kpi-card${!data.spendSummary.newTasksAllowed ? ' is-alert' : ''}`} data-testid="kpi-remaining-project">
              <span className="health-kpi-label">
                {data.selectedProject ? `Remaining ${data.selectedProject} budget` : 'Remaining project budgets'}
              </span>
              <strong className="health-kpi-value mono">
                {data.spendSummary.remainingProjectMicros !== null
                  ? formatUsdFromMicros(data.spendSummary.remainingProjectMicros)
                  : '—'}
              </strong>
              <span className="muted">
                {data.spendSummary.newTasksAllowed
                  ? `Active reserved: ${formatUsdFromMicros(data.spendSummary.activeReservedMicros)}`
                  : 'Buffer or ceiling reached — new work paused'}
              </span>
            </article>

            <article className="card health-kpi-card" data-testid="kpi-remaining-global">
              <span className="health-kpi-label">Remaining global budget</span>
              <strong className="health-kpi-value mono">
                {data.spendSummary.remainingGlobalMicros !== null
                  ? formatUsdFromMicros(data.spendSummary.remainingGlobalMicros)
                  : '—'}
              </strong>
              <span className="muted">
                {approvalBlocksCount} approval{approvalBlocksCount === 1 ? '' : 's'} · {timedWaitsCount} timed wait{timedWaitsCount === 1 ? '' : 's'}
              </span>
            </article>
          </section>

          <EvidenceCard
            icon="shield"
            title="Provider capacity & weekly pace"
            meta={
              <div className="badge-row">
                <Badge tone="accent">{measuredCount} Measured</Badge>
                <Badge tone="neutral">{estimatedCount} Estimated</Badge>
                <span className="muted">Snapshot {formatDisplayTime(data.generatedAt)}</span>
              </div>
            }
          >
            <p className="muted">
              Budget and provider quota are independent axes. <strong>Measured</strong> quotas come from live provider readings; <strong>Estimated</strong> quotas use local token estimates until a provider reading arrives. 20% of weekly quota stays reserved for interactive use.
            </p>
            <div className="provider-quota-grid" data-testid="provider-quota-grid">
              {data.providerQuotas.map((provider) => {
                const form = getPaceForm(provider.provider);
                const feedback = paceFeedback[provider.provider];
                const isOverPace = provider.weeklyUsedTokens > provider.allowedPaceTokens;
                return (
                  <article
                    key={provider.provider}
                    id={`pace-decision-${provider.provider}`}
                    className={`provider-quota-card${provider.waitKind === 'human-approval' ? ' is-approval' : provider.waitKind === 'timed-wait' ? ' is-timed-wait' : ''}`}
                    data-testid={`provider-card-${provider.provider}`}
                  >
                    <div className="provider-quota-header">
                      <div className="badge-row">
                        <strong className="mono">{provider.provider}</strong>
                        <Badge tone={provider.quotaSource === 'provider-reading' ? 'accent' : 'neutral'}>
                          {quotaSourceLabel(provider.quotaSource)}
                        </Badge>
                        <Badge tone="neutral">{provider.billingChoice}</Badge>
                      </div>
                      <div className="badge-row">
                        {provider.waitKind === 'human-approval' && <Badge tone="danger">Approval required</Badge>}
                        {provider.waitKind === 'timed-wait' && <Badge tone="warning">Timed wait</Badge>}
                        {paceStatusBadge(provider)}
                      </div>
                    </div>

                    <p className="muted">
                      {provider.quotaSource === 'provider-reading'
                        ? `Measured from provider reading${provider.lastReadingAt ? ` at ${formatDisplayTime(provider.lastReadingAt)}` : ''}.`
                        : 'Estimated from local token accounting (no provider reading recorded yet).'}
                    </p>

                    <div className="quota-meter-group">
                      <div className="quota-meter-row">
                        <span>5-hour window</span>
                        <span className="mono">
                          {formatTokens(provider.fiveHourUsedTokens)} / {formatTokens(provider.fiveHourLimitTokens)} ({formatTokens(provider.remainingFiveHourTokens)} left)
                        </span>
                      </div>
                      <div className="quota-bar" role="progressbar" aria-label={`${provider.provider} five hour usage`} aria-valuenow={provider.fiveHourUsedTokens} aria-valuemax={provider.fiveHourLimitTokens}>
                        <span
                          className={`quota-bar-fill${provider.remainingFiveHourTokens === 0 ? ' is-danger' : ''}`}
                          style={{ width: meterWidth(provider.fiveHourUsedTokens, provider.fiveHourLimitTokens) }}
                        />
                      </div>
                      <small className="muted">
                        Resets {formatDisplayTime(provider.fiveHourResetAt)}
                        {provider.waitKind === 'timed-wait' && provider.nextResetAt
                          ? ` · Auto-wait until ${formatDisplayTime(provider.nextResetAt)} (no approval needed)`
                          : ''}
                      </small>
                    </div>

                    <div className="quota-meter-group">
                      <div className="quota-meter-row">
                        <span>Weekly agent cap (80% after 20% interactive reserve)</span>
                        <span className="mono">
                          {formatTokens(provider.weeklyUsedTokens)} / {formatTokens(provider.agentWeeklyLimitTokens)} ({formatTokens(provider.remainingAgentWeeklyTokens)} left)
                        </span>
                      </div>
                      <div className="quota-bar" role="progressbar" aria-label={`${provider.provider} weekly usage`} aria-valuenow={provider.weeklyUsedTokens} aria-valuemax={provider.agentWeeklyLimitTokens}>
                        <span
                          className={`quota-bar-fill${isOverPace ? ' is-warning' : ''}`}
                          style={{ width: meterWidth(provider.weeklyUsedTokens, provider.agentWeeklyLimitTokens) }}
                        />
                      </div>
                      <small className="muted">
                        Weekly pace allowance: <span className="mono">{formatTokens(provider.allowedPaceTokens)}</span> ({Math.round(provider.elapsedWeekShare * 100)}% week elapsed +{provider.paceBufferPercent}% buffer) · Interactive reserve: <span className="mono">{formatTokens(provider.interactiveReserveTokens)}</span> · Resets {formatDisplayTime(provider.weeklyResetAt)}
                      </small>
                    </div>

                    <div className="badge-row">
                      <span className="muted">Running steps: <strong className="mono">{provider.runningStepsCount}</strong></span>
                      <span className="muted">
                        {data.selectedProject ? `${data.selectedProject} active steps:` : 'Tracked steps:'}{' '}
                        <strong className="mono">{provider.projectStepCount}</strong>
                      </span>
                    </div>

                    {provider.paceStatus === 'awaiting-decision' && (
                      <form className="pace-decision-form" onSubmit={(event) => handlePaceSubmit(provider.provider, event)}>
                        <div className="pace-decision-heading">
                          <Icon name="alert" />
                          <strong>Weekly pace decision required</strong>
                        </div>
                        <div className="form-grid">
                          <label className="field">
                            <span>Pace action</span>
                            <select
                              aria-label={`Weekly pace action for ${provider.provider}`}
                              value={form.decision}
                              onChange={(event) => updatePaceForm(provider.provider, { decision: event.target.value as WeeklyPaceDecision })}
                            >
                              {PACE_DECISION_OPTIONS.map((option) => (
                                <option key={option.value} value={option.value}>{option.label}</option>
                              ))}
                            </select>
                          </label>
                          <label className="field">
                            <span>Supervisor</span>
                            <input
                              type="text"
                              aria-label={`Supervisor for ${provider.provider} pace decision`}
                              value={form.actor}
                              onChange={(event) => updatePaceForm(provider.provider, { actor: event.target.value })}
                              placeholder="U123456"
                            />
                          </label>
                          <label className="field full-width">
                            <span>Reason (optional)</span>
                            <input
                              type="text"
                              aria-label={`Reason for ${provider.provider} pace decision`}
                              value={form.reason}
                              onChange={(event) => updatePaceForm(provider.provider, { reason: event.target.value })}
                              placeholder="Explain why you chose this pace action"
                            />
                          </label>
                        </div>
                        <div className="inline-actions">
                          <button
                            type="submit"
                            className="primary-button action-button-sm"
                            disabled={submittingProvider === provider.provider}
                          >
                            {submittingProvider === provider.provider ? 'Submitting…' : 'Record pace decision'}
                          </button>
                          <span className="muted">
                            {PACE_DECISION_OPTIONS.find((item) => item.value === form.decision)?.description}
                          </span>
                        </div>
                        {feedback && (
                          <div className={`outcome-notice outcome-${feedback.tone === 'success' ? 'accepted' : 'error'}`} role="status">
                            <Icon name={feedback.tone === 'success' ? 'check' : 'alert'} />
                            <div>
                              <strong>{feedback.title}</strong>
                              <p>{feedback.body}</p>
                            </div>
                          </div>
                        )}
                      </form>
                    )}
                  </article>
                );
              })}
            </div>
          </EvidenceCard>

          <EvidenceCard
            icon="alert"
            title="Blocked reservations & waits"
            meta={
              <div className="badge-row">
                <Badge tone={approvalBlocksCount > 0 ? 'danger' : 'neutral'}>{approvalBlocksCount} Approval required</Badge>
                <Badge tone={timedWaitsCount > 0 ? 'warning' : 'neutral'}>{timedWaitsCount} Timed wait</Badge>
              </div>
            }
          >
            <DataTable
              caption="Blocked budget and provider capacity reservations"
              columns={blockedColumns}
              rows={data.blockedReservations}
              rowKey={(row) => row.id}
              highlightRow={(row) => row.id === selectedBlock?.id}
              emptyTitle="No blocked reservations"
              emptyBody={
                data.selectedProject
                  ? `No budget or provider quota reservations are blocked for ${data.selectedProject}.`
                  : 'All budget and provider capacity reservations are currently clear.'
              }
            />

            {selectedBlock && (
              <div className="reservation-inspector" data-testid="reservation-inspector">
                <div className="provider-quota-header">
                  <div className="badge-row">
                    <Badge tone={selectedBlock.waitKind === 'human-approval' ? 'danger' : 'warning'}>
                      {waitClassificationLabel(selectedBlock.waitKind)}
                    </Badge>
                    <strong className="mono">{selectedBlock.jiraKey}</strong>
                    <span className="muted">Run {selectedBlock.run}{selectedBlock.stepNumber ? ` · Step ${selectedBlock.stepNumber}` : ''}</span>
                  </div>
                  <span className="muted">Recorded {formatDisplayTime(selectedBlock.occurredAt)}</span>
                </div>
                <p>{selectedBlock.summary}</p>
                <dl className="wait-row">
                  <div>
                    <dt>Classification</dt>
                    <dd>
                      {selectedBlock.waitKind === 'timed-wait'
                        ? 'Timed wait — resumes automatically after reset, no human approval required'
                        : 'Human approval required — blocked until an operator decides'}
                    </dd>
                  </div>
                  <div>
                    <dt>Axis &amp; scope</dt>
                    <dd className="mono">
                      {selectedBlock.source === 'budget'
                        ? `Budget (${selectedBlock.accountId ?? selectedBlock.projectKey})`
                        : `Provider quota (${selectedBlock.provider ?? 'unknown'})`}
                    </dd>
                  </div>
                  {selectedBlock.requestedMicros !== null && (
                    <div>
                      <dt>Requested / Increase</dt>
                      <dd className="mono">
                        {formatUsdFromMicros(selectedBlock.requestedMicros)}
                        {selectedBlock.requiredIncreaseMicros !== null
                          ? ` (+${formatUsdFromMicros(selectedBlock.requiredIncreaseMicros)} needed)`
                          : ''}
                      </dd>
                    </div>
                  )}
                  {selectedBlock.estimatedTokens !== null && (
                    <div>
                      <dt>Estimated step tokens</dt>
                      <dd className="mono">{formatTokens(selectedBlock.estimatedTokens)}</dd>
                    </div>
                  )}
                  {selectedBlock.retryAfter && (
                    <div>
                      <dt>Automatic retry after</dt>
                      <dd className="mono">{formatDisplayTime(selectedBlock.retryAfter)}</dd>
                    </div>
                  )}
                </dl>
                <div className="inline-actions">
                  {selectedBlock.pendingDecisionHref ? (
                    <a
                      className="primary-button action-button-sm"
                      href={selectedBlock.pendingDecisionHref.startsWith('#') ? selectedBlock.pendingDecisionHref : buildTaskHref(selectedBlock.pendingDecisionHref, query)}
                    >
                      {selectedBlock.pendingDecisionLabel ?? 'Open pending decision'}
                      <Icon name="chevron" />
                    </a>
                  ) : (
                    <a className="secondary-button action-button-sm" href={buildTaskHref(selectedBlock.taskHref, query)}>
                      Open Task detail
                      <Icon name="chevron" />
                    </a>
                  )}
                </div>
              </div>
            )}
          </EvidenceCard>

          <EvidenceCard
            icon="clock"
            title="Pending budget & pace decisions"
            meta={<Badge tone={data.pendingDecisions.length > 0 ? 'accent' : 'neutral'}>{data.pendingDecisions.length} open</Badge>}
          >
            <DataTable
              caption="Pending decisions linked from budgets and quotas"
              columns={decisionColumns}
              rows={data.pendingDecisions}
              rowKey={(row) => row.id}
              emptyTitle="No pending decisions"
              emptyBody={
                data.selectedProject
                  ? `No budget approvals, pace decisions, or Task gates are waiting for ${data.selectedProject}.`
                  : 'No budget approvals, pace decisions, or Task gates are currently waiting.'
              }
            />
          </EvidenceCard>

          <EvidenceCard
            icon="document"
            title="Budget hierarchy & remaining balances"
            meta={<span className="muted">Period {data.periodMonth}</span>}
          >
            <DataTable
              caption="Global, project, and task budget accounts"
              columns={accountColumns}
              rows={data.budgetAccounts}
              rowKey={(row) => row.accountId}
              highlightRow={(row) => row.exhausted || row.bufferReached}
              emptyTitle="No budget accounts configured"
              emptyBody="Register a global or project budget account to track ceilings and remaining balances."
            />
          </EvidenceCard>
        </>
      )}
    </main>
  );
}
