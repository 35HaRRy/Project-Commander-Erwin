import { BudgetHoldControls } from './BudgetHoldControls';
import { useRetainedSnapshot } from './retained-snapshot';
import { useVerifiedSession, projectChoices, projectFilterForSession, useVerifiedActor } from './operator-session';
import { type Navigate, queryValue, useQueryUpdater, TabPanel, tabProps, onTabKeyDown } from './navigation';
import { useEffect, useMemo, useState } from 'react';
import {
  PACE_DECISION_OPTIONS,
  budgetBlockReasonLabel,
  computeWeeklyQuotaBarGeometry,
  filterBlockedReservationsByWaitKind,
  filterBudgetAccountsByScopeTab,
  filterPendingDecisionsByKind,
  formatPercent,
  formatTokens,
  formatUsdFromMicros,
  isBudgetsSnapshotStale,
  paceDecisionLabel,
  quotaSourceLabel,
  validatePaceDecisionInput,
  waitClassificationLabel,
  type BudgetsDecisionFilterTab,
  type BudgetsScopeFilterTab,
  type BudgetsWaitFilterTab,
  type DashboardBudgetAccount,
  type DashboardBudgetPendingDecision,
  type DashboardBudgetsQuotas,
  type DashboardProviderQuota,
} from '../../src/dashboard-budgets-contract';
import { formatElapsed } from '../../src/dashboard-ui-contract';
import {
  FIXTURE_PACE_PREVIEW_TITLE,
  fixtureBudgetsQuotas,
  fixtureNow,
  readFixtureSelector,
} from './fixtures';
import type { WeeklyPaceDecision } from '../../src/provider-capacity';
import { readConfig } from './api';
import { readBudgetsQuotas, submitPaceDecision } from './budgets-api';
import {
  Badge,
  DataTable,
  EvidenceCard,
  Icon,
  StateView,
  formatDisplayTime,
  type DataTableColumn,
} from './components';

type BudgetsViewTab = 'overview' | 'quotas' | 'decisions' | 'waits' | 'budgets';
type DecisionsSubTab = 'queue' | 'pace';


interface PaceFormState {
  decision: WeeklyPaceDecision;
  actor: string;
  reason: string;
  submitting: boolean;
  notice: { tone: 'success' | 'danger'; title: string; message: string } | null;
}


function buildTaskHref(taskHref: string, query: URLSearchParams): string {
  const next = new URLSearchParams();
  if (readFixtureSelector(query)) next.set('fixture', 'task');
  if (query.get('viewport')) next.set('viewport', query.get('viewport')!);
  const suffix = next.toString() ? `?${next.toString()}` : '';
  return `${taskHref}${suffix}`;
}

function ratioPercent(numerator: number, denominator: number): number {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((numerator / denominator) * 100)));
}

function isFutureTimestamp(iso: string | null, nowMs: number): iso is string {
  if (!iso) return false;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && parsed > nowMs;
}

function accountStatusBadge(account: DashboardBudgetAccount) {
  if (account.exhausted) return <Badge tone="danger">Exhausted</Badge>;
  if (account.bufferReached) return <Badge tone="warning">Buffer reached</Badge>;
  if (account.warning) return <Badge tone="warning">Warning (≥80%)</Badge>;
  return <Badge tone="success">Healthy</Badge>;
}

function paceStatusBadge(provider: DashboardProviderQuota) {
  if (provider.paceStatus === 'awaiting-decision') return <Badge tone="danger">Pace approval needed</Badge>;
  if (provider.paceStatus === 'decided') {
    return <Badge tone="accent">Decided: {paceDecisionLabel(provider.activePaceDecision)}</Badge>;
  }
  return <Badge tone="success">Within pace</Badge>;
}

function decisionKindLabel(kind: DashboardBudgetPendingDecision['kind']): string {
  if (kind === 'budget-approval') return 'Budget approval';
  if (kind === 'pace-decision') return 'Weekly pace';
  return 'Task gate';
}

function decisionKindTone(kind: DashboardBudgetPendingDecision['kind']): 'danger' | 'warning' | 'accent' {
  if (kind === 'budget-approval' || kind === 'pace-decision') return 'danger';
  return 'warning';
}

function WeeklyQuotaTrack({
  provider,
  compact = false,
}: {
  provider: DashboardProviderQuota;
  compact?: boolean;
}) {
  const geom = computeWeeklyQuotaBarGeometry(provider);
  const fillTone =
    provider.paceStatus === 'awaiting-decision'
      ? 'is-danger'
      : geom.isPastPace || provider.waitKind === 'timed-wait'
        ? 'is-warning'
        : '';

  return (
    <div className={`budgets-weekly-meter ${compact ? 'is-compact' : ''}`}>
      <div className="budgets-weekly-head">
        <span>
          Weekly agent cap{' '}
          <strong className="mono">
            {formatTokens(provider.weeklyUsedTokens)} / {formatTokens(provider.agentWeeklyLimitTokens)}
          </strong>
        </span>
        <span className="mono muted">
          {formatPercent(provider.weeklyUsedTokens, provider.agentWeeklyLimitTokens)} of 80% cap
        </span>
      </div>

      {!compact && (
        <div className="budgets-weekly-marker-labels" aria-hidden="true">
          <span
            className="budgets-pace-callout mono"
            style={{ left: `${Math.min(72, Math.max(8, geom.pacePct))}%` }}
          >
            Pace {formatTokens(provider.allowedPaceTokens)}
          </span>
          <span className="budgets-reserve-callout mono">
            Reserve {formatTokens(provider.interactiveReserveTokens)}
          </span>
        </div>
      )}

      <div
        className="budgets-weekly-track"
        role="progressbar"
        aria-label={`${provider.provider} weekly agent quota`}
        aria-valuemin={0}
        aria-valuenow={provider.weeklyUsedTokens}
        aria-valuemax={provider.weeklyLimitTokens}
      >
        <span
          className={`budgets-weekly-fill ${fillTone}`}
          style={{ width: `${geom.usedPct}%` }}
        />
        <span
          className="budgets-weekly-reserve"
          style={{ width: `${geom.reservePct}%` }}
          title={`20% interactive reserve (${formatTokens(provider.interactiveReserveTokens)} tokens)`}
        />
        <span
          className="budgets-weekly-cap-line"
          style={{ left: `${geom.agentCapPct}%` }}
          title={`Agent cap: ${formatTokens(provider.agentWeeklyLimitTokens)} tokens`}
        />
        <span
          className="budgets-weekly-pace-line"
          style={{ left: `${geom.pacePct}%` }}
          title={`Allowed pace: ${formatTokens(provider.allowedPaceTokens)} tokens`}
        />
      </div>

      <div className="budgets-weekly-foot">
        <span className="mono">
          Pace {formatTokens(provider.allowedPaceTokens)} ({Math.round(provider.elapsedWeekShare * 100)}% wk +{provider.paceBufferPercent}%)
        </span>
        <span className="mono">
          20% reserve {formatTokens(provider.interactiveReserveTokens)}
        </span>
      </div>
    </div>
  );
}

export function BudgetsQuotasPage({
  query,
  navigate,
}: {
  query: URLSearchParams;
  navigate: Navigate;
}) {
  const fixture = readFixtureSelector(query);
  const verifiedActor = useVerifiedActor();
  const session = useVerifiedSession();
  const project = projectFilterForSession(session, query.get('project') || '');
  const [reloadTick, setReloadTick] = useState(0);
  const [configError, setConfigError] = useState(false);
  const [configRetry, setConfigRetry] = useState(0);
  const [config, setConfig] = useState<{ supervisor: string | null; decisionToken: string | null }>({
    supervisor: null,
    decisionToken: null,
  });
  const updateUrl = useQueryUpdater('/dashboard/budgets', navigate);
  const [activeView, setActiveView] = queryValue<BudgetsViewTab>(query, 'view', 'overview', updateUrl, ['overview', 'quotas', 'decisions', 'waits', 'budgets']);
  const [quotaProviderFilter, setQuotaProviderFilter] = queryValue<string>(query, 'provider', 'all', updateUrl);
  const [decisionsSubTab, setDecisionsSubTab] = queryValue<DecisionsSubTab>(query, 'decisions', 'queue', updateUrl, ['queue', 'pace']);
  const [decisionKindFilter, setDecisionKindFilter] = queryValue<BudgetsDecisionFilterTab>(query, 'decisionKind', 'all', updateUrl, ['all', 'budget-approval', 'pace-decision', 'task-gate']);
  const [paceProvider, setPaceProvider] = queryValue<string>(query, 'paceProvider', 'claude-code', updateUrl);
  const [waitFilter, setWaitFilter] = queryValue<BudgetsWaitFilterTab>(query, 'wait', 'all', updateUrl, ['all', 'human-approval', 'timed-wait']);
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [budgetScopeTab, setBudgetScopeTab] = queryValue<BudgetsScopeFilterTab>(query, 'scope', 'all', updateUrl, ['all', 'attention', 'global', 'project', 'task']);
  const [paceForms, setPaceForms] = useState<Record<string, PaceFormState>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (fixture) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [fixture]);

  useEffect(() => {
    if (fixture || verifiedActor) return;
    let cancelled = false;
    setConfigError(false);
    readConfig().then(config => { if (!cancelled) setConfig(config); }).catch(() => {
      if (!cancelled) {
        setConfig({ supervisor: null, decisionToken: null });
        setConfigError(true);
      }
    });
    return () => { cancelled = true; };
  }, [fixture, verifiedActor, configRetry]);

  const { state, refreshError, setState } = useRetainedSnapshot<DashboardBudgetsQuotas>(JSON.stringify([fixture, project]), reloadTick, () => {
    if (fixture === 'loading' || fixture === 'budgets-loading') return null;
    if (fixture === 'error' || fixture === 'budgets-error') throw new Error('Budget and provider quota API returned 503 Service Unavailable.');
    if (fixture) return fixtureBudgetsQuotas(fixture === 'empty' || fixture === 'budgets-empty' ? 'empty' : fixture === 'stale' || fixture === 'budgets-stale' ? 'stale' : 'budgets', project || undefined);
    return readBudgetsQuotas(project || undefined);
  }, fixture ? 0 : 30_000);

  const data = state.status === 'ready' ? state.data : null;

  const filteredWaits = useMemo(
    () => (data ? filterBlockedReservationsByWaitKind(data.blockedReservations, waitFilter) : []),
    [data, waitFilter],
  );

  useEffect(() => {
    if (!data) return;
    const validSelected = filteredWaits.find((row) => row.id === selectedBlockId);
    if (!validSelected) {
      setSelectedBlockId(filteredWaits[0]?.id ?? null);
    }
  }, [data, filteredWaits, selectedBlockId]);

  useEffect(() => {
    if (!data || data.providerQuotas.length === 0) return;
    const hasCurrent = data.providerQuotas.some((item) => item.provider === paceProvider);
    if (!hasCurrent) {
      const awaiting = data.providerQuotas.find((item) => item.paceStatus === 'awaiting-decision');
      // Correct obsolete/default providers in the current URL, rather than
      // adding a history entry that would re-trigger normalization on Back.
      const replacement = awaiting?.provider ?? data.providerQuotas[0]!.provider;
      const next = new URLSearchParams(window.location.search);
      if (replacement === 'claude-code') next.delete('paceProvider');
      else next.set('paceProvider', replacement);
      navigate('/dashboard/budgets', next, true);
    }
  }, [data, paceProvider, navigate]);

  function selectProject(nextProject: string) {
    const next = new URLSearchParams(query);
    if (nextProject) next.set('project', nextProject);
    else next.delete('project');
    navigate('/dashboard/budgets', next);
  }

  function getPaceForm(provider: DashboardProviderQuota): PaceFormState {
    const form = (
      paceForms[provider.provider] ?? {
        decision: provider.activePaceDecision ?? 'move-to-fallback',
        actor: provider.paceDecisionActor ?? config.supervisor ?? '',
        reason: provider.paceDecisionReason ?? '',
        submitting: false,
        notice: null,
      }
    );
    return verifiedActor ? { ...form, actor: verifiedActor } : form;
  }

  function updatePaceForm(providerName: string, patch: Partial<PaceFormState>) {
    setPaceForms((current) => {
      const provider = data?.providerQuotas.find((item) => item.provider === providerName);
      const base: PaceFormState =
        current[providerName] ?? {
          decision: provider?.activePaceDecision ?? 'move-to-fallback',
          actor: provider?.paceDecisionActor ?? config.supervisor ?? '',
          reason: provider?.paceDecisionReason ?? '',
          submitting: false,
          notice: null,
        };
      return {
        ...current,
        [providerName]: { ...base, ...patch },
      };
    });
  }

  function openPaceDecisionFor(providerName: string) {
    setPaceProvider(providerName);
    setDecisionsSubTab('pace');
    setActiveView('decisions');
  }

  function openQuotaFor(providerName: string) {
    setQuotaProviderFilter(providerName);
    setActiveView('quotas');
  }

  async function handlePaceSubmit(providerName: string) {
    if (refreshError) return;
    const provider = data?.providerQuotas.find((item) => item.provider === providerName);
    if (!provider) return;
    const form = getPaceForm(provider);
    const validationError = validatePaceDecisionInput({ actor: form.actor, decision: form.decision });
    if (validationError) {
      updatePaceForm(providerName, {
        notice: { tone: 'danger', title: 'Decision incomplete', message: validationError },
      });
      return;
    }

    if (fixture) {
      updatePaceForm(providerName, {
        notice: {
          tone: 'success',
          title: FIXTURE_PACE_PREVIEW_TITLE,
          message: `${providerName}: ${paceDecisionLabel(form.decision)} by ${form.actor.trim()}.`,
        },
      });
      if (data) {
        setState({
          status: 'ready',
          error: null,
          data: {
            ...data,
            providerQuotas: data.providerQuotas.map((item) =>
              item.provider === providerName
                ? {
                    ...item,
                    paceStatus: 'decided',
                    activePaceDecision: form.decision,
                    paceDecisionActor: form.actor.trim(),
                    paceDecisionReason: form.reason.trim() || null,
                    paceDecidedAt: fixtureNow,
                    waitKind: 'none',
                  }
                : item,
            ),
            pendingDecisions: data.pendingDecisions.filter((item) => item.id !== `pace-decision:${providerName}`),
          },
        });
      }
      return;
    }

    updatePaceForm(providerName, { submitting: true, notice: null });
    try {
      await submitPaceDecision({
        provider: providerName,
        decision: form.decision,
        actor: form.actor.trim(),
        ...(form.reason.trim() ? { reason: form.reason.trim() } : {}),
      });
      updatePaceForm(providerName, {
        submitting: false,
        notice: {
          tone: 'success',
          title: 'Weekly pace decision recorded',
          message: `${providerName} updated to ${paceDecisionLabel(form.decision)} by ${form.actor.trim()}.`,
        },
      });
      setReloadTick((tick) => tick + 1);
    } catch (error) {
      updatePaceForm(providerName, {
        submitting: false,
        notice: {
          tone: 'danger',
          title: 'Pace decision failed',
          message: error instanceof Error ? error.message : 'Unable to save weekly pace decision.',
        },
      });
    }
  }

  function handleTaskLinkClick(event: React.MouseEvent<HTMLAnchorElement>, targetHref: string) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    const nextQuery = new URLSearchParams();
    if (readFixtureSelector(query)) nextQuery.set('fixture', 'task');
    if (query.get('viewport')) nextQuery.set('viewport', query.get('viewport')!);
    navigate(targetHref, nextQuery);
  }

  if (state.status === 'loading') {
    return (
      <main className="page budgets-page">
        <StateView
          kind="loading"
          title="Loading budgets and provider quotas"
          body="Reading daily and monthly spend, budget accounts, provider quota readings, and blocked reservations."
        />
      </main>
    );
  }

  if (state.status === 'error') {
    return (
      <main className="page budgets-page">
        <StateView
          kind="error"
          title="Budgets and quotas unavailable"
          body={state.error}
          action={
            <button type="button" className="primary-button" onClick={() => setReloadTick((t) => t + 1)}>
              Retry
            </button>
          }
        />
      </main>
    );
  }

  if (!data) return null;

  const referenceNowMs = fixture ? Date.parse(fixtureNow) : nowMs;
  const stale = isBudgetsSnapshotStale(data.generatedAt, referenceNowMs, data.staleThresholdMs);
  const staleAgeMs = Math.max(0, referenceNowMs - Date.parse(data.generatedAt));
  const isEmpty =
    data.budgetAccounts.length === 0 &&
    data.providerQuotas.length === 0 &&
    data.blockedReservations.length === 0 &&
    data.pendingDecisions.length === 0;

  const availableProjects = projectChoices(session, data.projects);
  const awaitingPaceProviders = data.providerQuotas.filter((p) => p.paceStatus === 'awaiting-decision');
  const measuredCount = data.providerQuotas.filter((p) => p.quotaSource === 'provider-reading').length;
  const estimatedCount = data.providerQuotas.length - measuredCount;
  const approvalBlocksCount = data.blockedReservations.filter((r) => r.waitKind === 'human-approval').length;
  const timedWaitsCount = data.blockedReservations.filter((r) => r.waitKind === 'timed-wait').length;
  const attentionAccountsCount = data.budgetAccounts.filter((a) => a.exhausted || a.bufferReached).length;

  const heroStatus =
    approvalBlocksCount > 0 || awaitingPaceProviders.length > 0
      ? { label: 'Approval required', tone: 'tone-danger' }
      : timedWaitsCount > 0
        ? { label: 'Timed wait active', tone: 'tone-warning' }
        : { label: 'Within pace & budget', tone: 'tone-success' };

  const visibleProviders =
    quotaProviderFilter === 'all'
      ? data.providerQuotas
      : data.providerQuotas.filter((p) => p.provider === quotaProviderFilter);

  const selectedBlock = filteredWaits.find((row) => row.id === selectedBlockId) ?? filteredWaits[0] ?? null;
  const filteredDecisions = filterPendingDecisionsByKind(data.pendingDecisions, decisionKindFilter);
  const filteredBudgetAccounts = filterBudgetAccountsByScopeTab(data.budgetAccounts, budgetScopeTab);
  const activePaceTarget =
    data.providerQuotas.find((p) => p.provider === paceProvider) ??
    awaitingPaceProviders[0] ??
    data.providerQuotas[0] ??
    null;

  const decisionColumns: DataTableColumn<DashboardBudgetPendingDecision>[] = [
    {
      key: 'kind',
      header: 'Kind',
      render: (row) => <Badge tone={decisionKindTone(row.kind)}>{decisionKindLabel(row.kind)}</Badge>,
    },
    {
      key: 'scope',
      header: 'Scope',
      render: (row) => (
        <div className="cell-stack">
          <span className="mono">{row.jiraKey ?? row.provider ?? row.projectKey ?? 'Global'}</span>
          {row.projectKey && row.jiraKey && <small className="muted">{row.projectKey}</small>}
        </div>
      ),
    },
    {
      key: 'decision',
      header: 'Decision needed',
      render: (row) => (
        <div className="cell-stack">
          <strong>{row.title}</strong>
          <small className="muted">{row.reason}</small>
        </div>
      ),
    },
    {
      key: 'waiting',
      header: 'Waiting',
      render: (row) => (
        <div className="cell-stack">
          <span className="mono">{formatElapsed(row.waitingMs)}</span>
          <small className="muted">{formatDisplayTime(row.requestedAt)}</small>
        </div>
      ),
    },
    {
      key: 'action',
      header: 'Action',
      render: (row) =>
        row.href.startsWith('#') ? (
          <button
            type="button"
            className="primary-button budgets-compact-btn"
            onClick={() => openPaceDecisionFor(row.provider ?? 'claude-code')}
          >
            {row.actionLabel}
          </button>
        ) : (
          <a
            className="primary-button budgets-compact-btn"
            href={buildTaskHref(row.href, query)}
            onClick={(event) => handleTaskLinkClick(event, row.href)}
          >
            {row.actionLabel}
          </a>
        ),
    },
  ];

  const budgetColumns: DataTableColumn<DashboardBudgetAccount>[] = [
    {
      key: 'account',
      header: 'Account',
      render: (row) => {
        const indentClass =
          budgetScopeTab === 'all'
            ? row.scope === 'task'
              ? 'budgets-indent-2'
              : row.scope === 'project'
                ? 'budgets-indent-1'
                : ''
            : '';
        return (
          <div className={`cell-stack ${indentClass}`}>
            <span className="mono">{row.accountId}</span>
            <small className="muted">
              {row.scope === 'global'
                ? 'Global ceiling'
                : row.scope === 'project'
                  ? `Project ${row.projectKey}`
                  : `Task ${row.jiraKey} (${row.projectKey})`}
              {row.parentAccountId ? ` · under ${row.parentAccountId}` : ''}
            </small>
          </div>
        );
      },
    },
    {
      key: 'spent',
      header: 'Spent (Sub · API)',
      render: (row) => (
        <div className="cell-stack">
          <span className="mono">{formatUsdFromMicros(row.spentMicros)}</span>
          <small className="muted mono">
            Sub {formatUsdFromMicros(row.subscriptionSpentMicros)} · API {formatUsdFromMicros(row.apiSpentMicros)}
          </small>
        </div>
      ),
    },
    {
      key: 'reserved',
      header: 'Reserved',
      render: (row) => <span className="mono">{formatUsdFromMicros(row.reservedMicros)}</span>,
    },
    {
      key: 'remaining',
      header: 'Remaining / Limit',
      render: (row) => (
        <div className="cell-stack">
          <span className="mono">
            {formatUsdFromMicros(row.remainingMicros)} / {formatUsdFromMicros(row.ceilingMicros)}
          </span>
          <div
            className="budgets-inline-bar"
            role="progressbar"
            aria-label={`${row.accountId} budget usage`}
            aria-valuemin={0}
            aria-valuenow={row.committedMicros}
            aria-valuemax={row.ceilingMicros}
          >
            <span
              className={`quota-bar-fill ${row.exhausted ? 'is-danger' : row.bufferReached || row.warning ? 'is-warning' : ''}`}
              style={{ width: `${ratioPercent(row.committedMicros, row.ceilingMicros)}%` }}
            />
          </div>
        </div>
      ),
    },
    {
      key: 'buffer',
      header: 'Buffer',
      render: (row) => (
        <span className="mono">
          {row.bufferPercent}% ({formatUsdFromMicros(row.bufferReserveMicros)})
        </span>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (row) => accountStatusBadge(row),
    },
  ];

  return (
    <main className="page budgets-page" data-testid="budgets-quotas-page">
      <header className="budgets-hero">
        <div className="budgets-hero-copy">
          <div className="budgets-eyebrow">
            <span className={`budgets-verdict-label ${heroStatus.tone}`}>{heroStatus.label}</span>
            <span aria-hidden="true">·</span>
            <span className="mono">{data.selectedProject ?? 'All projects'}</span>
            <span aria-hidden="true">·</span>
            <span className="mono">Snapshot {formatDisplayTime(data.generatedAt)}</span>
          </div>
          <h1>Budgets &amp; Provider Quotas</h1>
          <p className="budgets-hero-sub">
            Track daily and monthly API-equivalent spend, remaining budgets, measured vs estimated provider capacity, and weekly pace.
          </p>
        </div>

        <div className="budgets-hero-controls">
          <div className="budgets-segmented" role="group" aria-label="Project scope">
            <button
              type="button"
              className={project === '' ? 'is-active' : ''}
              aria-pressed={project === ''}
              onClick={() => selectProject('')}
            >
              All projects
            </button>
            {availableProjects.map((key) => (
              <button
                key={key}
                type="button"
                className={project === key ? 'is-active' : ''}
                aria-pressed={project === key}
                onClick={() => selectProject(key)}
              >
                {key}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="secondary-button budgets-compact-btn"
            aria-label="Refresh budgets and quotas"
            onClick={() => setReloadTick((tick) => tick + 1)}
          >
            <Icon name="retry" />
            Refresh
          </button>
        </div>
      </header>

      {configError && <p className="notice notice-error" role="alert">Configuration unavailable. <button type="button" className="secondary-button" onClick={() => setConfigRetry(value => value + 1)}>Retry configuration</button></p>}
      {refreshError && <p className="notice notice-error" role="alert">Refresh failed: {refreshError}. Showing last successful snapshot.</p>}
      {stale && (
        <div className="notice warning budgets-stale-banner" role="status" data-testid="budgets-stale-banner">
          <Icon name="clock" />
          <div className="notice-body">
            <strong>Budget and quota snapshot may be stale</strong>
            <p>
              Last captured {formatDisplayTime(data.generatedAt)} ({formatElapsed(staleAgeMs)} ago). Refresh before deciding weekly pace or ceiling increases.
            </p>
          </div>
          <button
            type="button"
            className="secondary-button budgets-compact-btn"
            aria-label="Refresh budgets and quotas"
            onClick={() => setReloadTick((tick) => tick + 1)}
          >
            Refresh
          </button>
        </div>
      )}

      {isEmpty ? (
        <StateView
          kind="empty"
          title="No budget or provider quota data yet"
          body="Budget accounts, provider capacity windows, and reservations will appear here once projects and runs are configured."
          action={
            project ? (
              <button type="button" className="secondary-button" onClick={() => selectProject('')}>
                Show all projects
              </button>
            ) : undefined
          }
        />
      ) : (
        <>
          <div className="budgets-view-bar">
            <div className="budgets-tablist" role="tablist" onKeyDown={onTabKeyDown} aria-label="Budgets and quotas views">
              <button
                type="button"
                {...tabProps('budget-view', 'overview', activeView === 'overview')}
                className={`budgets-tab ${activeView === 'overview' ? 'is-active' : ''}`}
                onClick={() => setActiveView('overview')}
              >
                Overview
              </button>
              <button
                type="button"
                {...tabProps('budget-view', 'quotas', activeView === 'quotas')}
                className={`budgets-tab ${activeView === 'quotas' ? 'is-active' : ''}`}
                onClick={() => setActiveView('quotas')}
              >
                Quotas &amp; Pace
                {awaitingPaceProviders.length > 0 && (
                  <span className="budgets-tab-count is-urgent mono">{awaitingPaceProviders.length}</span>
                )}
              </button>
              <button
                type="button"
                {...tabProps('budget-view', 'decisions', activeView === 'decisions')}
                className={`budgets-tab ${activeView === 'decisions' ? 'is-active' : ''}`}
                onClick={() => setActiveView('decisions')}
              >
                Decisions
                <span className={`budgets-tab-count mono ${data.pendingDecisions.length > 0 ? 'is-urgent' : ''}`}>
                  {data.pendingDecisions.length}
                </span>
              </button>
              <button
                type="button"
                {...tabProps('budget-view', 'waits', activeView === 'waits')}
                className={`budgets-tab ${activeView === 'waits' ? 'is-active' : ''}`}
                onClick={() => setActiveView('waits')}
              >
                Blocked Waits
                <span className="budgets-tab-count mono">{data.blockedReservations.length}</span>
              </button>
              <button
                type="button"
                {...tabProps('budget-view', 'budgets', activeView === 'budgets')}
                className={`budgets-tab ${activeView === 'budgets' ? 'is-active' : ''}`}
                onClick={() => setActiveView('budgets')}
              >
                Budgets
                {attentionAccountsCount > 0 && (
                  <span className="budgets-tab-count mono">{attentionAccountsCount}</span>
                )}
              </button>
            </div>

            <div className="budgets-view-actions">
              {awaitingPaceProviders.length > 0 && activeView !== 'decisions' && (
                <button
                  type="button"
                  className="primary-button budgets-compact-btn"
                  onClick={() => openPaceDecisionFor(awaitingPaceProviders[0]!.provider)}
                >
                  Decide weekly pace
                </button>
              )}
              {data.blockedReservations.length > 0 && activeView !== 'waits' && (
                <button
                  type="button"
                  className="secondary-button budgets-compact-btn"
                  onClick={() => setActiveView('waits')}
                >
                  Inspect waits ({data.blockedReservations.length})
                </button>
              )}
            </div>
          </div>

          <TabPanel group="budget-view" tab={activeView}>
          {activeView === 'overview' && (
            <div className="budgets-overview">
              <section className="budgets-kpi-strip" aria-label="Spend and budget summary">
                <button
                  type="button"
                  className="budgets-kpi-cell"
                  data-testid="kpi-daily-spend"
                  onClick={() => {
                    setBudgetScopeTab('all');
                    setActiveView('budgets');
                  }}
                >
                  <span className="kpi-label">Daily spend ({data.dayUtc})</span>
                  <strong className="kpi-value mono">{formatUsdFromMicros(data.spendSummary.dailySpendMicros)}</strong>
                  <span className="budgets-kpi-sub muted mono">
                    Sub {formatUsdFromMicros(data.spendSummary.dailySubscriptionMicros)} · API {formatUsdFromMicros(data.spendSummary.dailyApiMicros)}
                  </span>
                </button>

                <button
                  type="button"
                  className="budgets-kpi-cell"
                  data-testid="kpi-monthly-spend"
                  onClick={() => {
                    setBudgetScopeTab('all');
                    setActiveView('budgets');
                  }}
                >
                  <span className="kpi-label">Monthly spend ({data.periodMonth})</span>
                  <strong className="kpi-value mono">{formatUsdFromMicros(data.spendSummary.monthlySpendMicros)}</strong>
                  <span className="budgets-kpi-sub muted mono">
                    Sub {formatUsdFromMicros(data.spendSummary.monthlySubscriptionMicros)} · API {formatUsdFromMicros(data.spendSummary.monthlyApiMicros)}
                  </span>
                </button>

                <button
                  type="button"
                  className="budgets-kpi-cell"
                  data-testid="kpi-active-reserved"
                  onClick={() => setActiveView('waits')}
                >
                  <span className="kpi-label">Active reserved</span>
                  <strong className="kpi-value mono">{formatUsdFromMicros(data.spendSummary.activeReservedMicros)}</strong>
                  <span className="budgets-kpi-sub muted">
                    {approvalBlocksCount} approval · {timedWaitsCount} timed wait
                  </span>
                </button>

                <button
                  type="button"
                  className={`budgets-kpi-cell ${!data.spendSummary.newTasksAllowed ? 'is-alert' : ''}`}
                  data-testid="kpi-remaining-project"
                  onClick={() => {
                    setBudgetScopeTab(attentionAccountsCount > 0 ? 'attention' : 'all');
                    setActiveView('budgets');
                  }}
                >
                  <span className="kpi-label">
                    {data.selectedProject ? `Remaining ${data.selectedProject} budget` : 'Remaining project budgets'}
                  </span>
                  <strong className="kpi-value mono">
                    {data.spendSummary.remainingProjectMicros !== null
                      ? formatUsdFromMicros(data.spendSummary.remainingProjectMicros)
                      : '—'}
                  </strong>
                  <span className="budgets-kpi-sub">
                    <span className="mono muted" data-testid="kpi-remaining-global">
                      Global{' '}
                      {data.spendSummary.remainingGlobalMicros !== null
                        ? formatUsdFromMicros(data.spendSummary.remainingGlobalMicros)
                        : '—'}
                    </span>
                    <span aria-hidden="true"> · </span>
                    <span className={data.spendSummary.newTasksAllowed ? 'tone-success' : 'tone-warning'}>
                      {data.spendSummary.newTasksAllowed ? 'New work allowed' : 'Buffer reached'}
                    </span>
                  </span>
                </button>
              </section>

              <div className="budgets-overview-grid">
                <EvidenceCard
                  icon="shield"
                  title="Provider capacity"
                  meta={
                    <div className="budgets-card-meta">
                      <span className="muted mono">{measuredCount} Measured · {estimatedCount} Estimated</span>
                      <button
                        type="button"
                        className="health-inline-link"
                        onClick={() => {
                          setQuotaProviderFilter('all');
                          setActiveView('quotas');
                        }}
                      >
                        Open quotas →
                      </button>
                    </div>
                  }
                >
                  <div className="budgets-provider-summary-list">
                    {data.providerQuotas.map((provider) => {
                      const isMeasured = provider.quotaSource === 'provider-reading';
                      return (
                        <article
                          key={provider.provider}
                          className={`budgets-provider-summary-row ${isMeasured ? 'is-measured' : 'is-estimated'} ${provider.waitKind === 'human-approval' ? 'is-approval' : provider.waitKind === 'timed-wait' ? 'is-timed-wait' : ''}`}
                          data-testid={`overview-provider-${provider.provider}`}
                        >
                          <div className="budgets-provider-row-head">
                            <div className="badge-row">
                              <strong className="mono">{provider.provider}</strong>
                              <Badge tone={isMeasured ? 'accent' : 'neutral'}>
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

                          <p className="budgets-provider-source-note">
                            {provider.readingState === 'unavailable' ? 'Quota reading unavailable; new work is held until reliable evidence is restored.' : provider.readingState === 'estimate-warning' ? 'Using conservative local token estimates; last successful provider reading has not been renewed.' : provider.readingState === 'refresh-required' ? 'Provider reading is older than five minutes; refresh is due.' : isMeasured && provider.lastReadingAt
                              ? `Measured from provider reading at ${formatDisplayTime(provider.lastReadingAt)}.`
                              : 'Estimated from local token accounting (no provider reading recorded yet).'}
                          </p>

                          <WeeklyQuotaTrack provider={provider} compact />

                          <div className="budgets-provider-row-foot">
                            <span className="mono muted">
                              5h window: {formatTokens(provider.fiveHourUsedTokens)} / {formatTokens(provider.fiveHourLimitTokens)} ({formatTokens(provider.remainingFiveHourTokens)} left)
                              {isFutureTimestamp(provider.fiveHourFullUntil, referenceNowMs)
                                ? ` · Auto-wait until ${formatDisplayTime(provider.fiveHourFullUntil)}`
                                : ''}
                            </span>
                            <button
                              type="button"
                              className="health-inline-link"
                              onClick={() => openQuotaFor(provider.provider)}
                            >
                              Details →
                            </button>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </EvidenceCard>

                <EvidenceCard
                  icon="alert"
                  title="Needs attention"
                  meta={
                    <div className="budgets-card-meta">
                      <span className="muted mono">{approvalBlocksCount} approval · {timedWaitsCount} timed</span>
                      <button
                        type="button"
                        className="health-inline-link"
                        onClick={() => {
                          setDecisionsSubTab('queue');
                          setActiveView('decisions');
                        }}
                      >
                        All decisions →
                      </button>
                    </div>
                  }
                >
                  <div className="budgets-attention-list">
                    {data.pendingDecisions.length === 0 ? (
                      <div className="health-empty-inline">
                        <Icon name="check" />
                        <div>
                          <strong>No pending budget or pace decisions</strong>
                          <p>Provider pace and budget ceilings are clear for this scope.</p>
                        </div>
                      </div>
                    ) : (
                      data.pendingDecisions.map((decision) => (
                        <div key={decision.id} className="budgets-attention-row">
                          <div className="budgets-attention-copy">
                            <div className="badge-row">
                              <Badge tone={decisionKindTone(decision.kind)}>{decisionKindLabel(decision.kind)}</Badge>
                              <span className="mono">{decision.jiraKey ?? decision.provider ?? decision.projectKey ?? 'Global'}</span>
                              <span className="muted mono">· {formatElapsed(decision.waitingMs)}</span>
                            </div>
                            <strong>{decision.title}</strong>
                            <p className="muted">{decision.reason}</p>
                          </div>
                          <div className="budgets-attention-action">
                            {decision.href.startsWith('#') ? (
                              <button
                                type="button"
                                className="primary-button budgets-compact-btn"
                                onClick={() => openPaceDecisionFor(decision.provider ?? 'claude-code')}
                              >
                                {decision.actionLabel}
                              </button>
                            ) : (
                              <a
                                className="primary-button budgets-compact-btn"
                                href={buildTaskHref(decision.href, query)}
                                onClick={(event) => handleTaskLinkClick(event, decision.href)}
                              >
                                {decision.actionLabel}
                              </a>
                            )}
                          </div>
                        </div>
                      ))
                    )}

                    <div className="budgets-overview-shortcuts">
                      <button
                        type="button"
                        className="budgets-shortcut-btn"
                        onClick={() => setActiveView('waits')}
                      >
                        <span>
                          Inspect <strong>{data.blockedReservations.length} blocked waits</strong> ({approvalBlocksCount} approval, {timedWaitsCount} timed wait)
                        </span>
                        <span className="mono">→</span>
                      </button>
                      <button
                        type="button"
                        className="budgets-shortcut-btn"
                        onClick={() => {
                          setBudgetScopeTab(attentionAccountsCount > 0 ? 'attention' : 'all');
                          setActiveView('budgets');
                        }}
                      >
                        <span>
                          View <strong>{data.budgetAccounts.length} budget accounts</strong> ({attentionAccountsCount} near limit)
                        </span>
                        <span className="mono">→</span>
                      </button>
                    </div>
                  </div>
                </EvidenceCard>
              </div>
            </div>
          )}

          {activeView === 'quotas' && (
            <div className="budgets-subview" data-testid="budgets-view-quotas">
              <div className="budgets-subview-header">
                <div>
                  <h2>Provider capacity &amp; weekly pace</h2>
                  <p>
                    Compare measured provider readings against estimated local token accounting, 5-hour windows, weekly pace markers, and the 20% interactive reserve.
                  </p>
                </div>
                <div className="budgets-segmented" role="group" aria-label="Provider filter">
                  <button
                    type="button"
                    className={quotaProviderFilter === 'all' ? 'is-active' : ''}
                    aria-pressed={quotaProviderFilter === 'all'}
                    onClick={() => setQuotaProviderFilter('all')}
                  >
                    Both providers ({data.providerQuotas.length})
                  </button>
                  {data.providerQuotas.map((p) => (
                    <button
                      key={p.provider}
                      type="button"
                      className={quotaProviderFilter === p.provider ? 'is-active' : ''}
                      aria-pressed={quotaProviderFilter === p.provider}
                      onClick={() => setQuotaProviderFilter(p.provider)}
                    >
                      {p.provider}
                    </button>
                  ))}
                </div>
              </div>

              <div className={`provider-quota-grid ${visibleProviders.length === 1 ? 'is-single' : ''}`}>
                {visibleProviders.map((provider) => {
                  const isMeasured = provider.quotaSource === 'provider-reading';
                  const fiveHourPct = ratioPercent(provider.fiveHourUsedTokens, provider.fiveHourLimitTokens);
                  return (
                    <article
                      key={provider.provider}
                      className={`provider-quota-card ${isMeasured ? 'is-measured' : 'is-estimated'} ${provider.waitKind === 'human-approval' ? 'is-approval' : provider.waitKind === 'timed-wait' ? 'is-timed-wait' : ''}`}
                      data-testid={`provider-card-${provider.provider}`}
                    >
                      <div className="provider-quota-header">
                        <div className="badge-row">
                          <strong className="mono">{provider.provider}</strong>
                          <Badge tone={isMeasured ? 'accent' : 'neutral'}>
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
                        {provider.readingState === 'unavailable' ? 'Quota reading unavailable; new work is held until reliable evidence is restored.' : provider.readingState === 'estimate-warning' ? 'Using conservative local token estimates; last successful provider reading has not been renewed.' : provider.readingState === 'refresh-required' ? 'Provider reading is older than five minutes; refresh is due.' : isMeasured && provider.lastReadingAt
                          ? `Measured from provider reading at ${formatDisplayTime(provider.lastReadingAt)}.`
                          : 'Estimated from local token accounting (no provider reading recorded yet).'}
                      </p>

                      <dl className="budgets-provider-stats">
                        <div>
                          <dt>Running steps</dt>
                          <dd className="mono">{provider.runningStepsCount}</dd>
                        </div>
                        <div>
                          <dt>Tracked steps</dt>
                          <dd className="mono">{provider.projectStepCount}</dd>
                        </div>
                        <div>
                          <dt>Weekly reset</dt>
                          <dd className="mono">{formatDisplayTime(provider.weeklyResetAt)}</dd>
                        </div>
                      </dl>

                      <div className="quota-meter-group">
                        <div className="quota-meter-row">
                          <span>5-hour window</span>
                          <span className="mono">
                            {formatTokens(provider.fiveHourUsedTokens)} / {formatTokens(provider.fiveHourLimitTokens)} ({formatTokens(provider.remainingFiveHourTokens)} left)
                          </span>
                        </div>
                        <div
                          className="quota-bar"
                          role="progressbar"
                          aria-label={`${provider.provider} 5-hour quota`}
                          aria-valuemin={0}
                          aria-valuenow={provider.fiveHourUsedTokens}
                          aria-valuemax={provider.fiveHourLimitTokens}
                        >
                          <span
                            className={`quota-bar-fill ${fiveHourPct >= 100 ? 'is-warning' : ''}`}
                            style={{ width: `${fiveHourPct}%` }}
                          />
                        </div>
                        <small className="muted mono">
                          {isFutureTimestamp(provider.fiveHourFullUntil, referenceNowMs)
                            ? `Auto-wait until ${formatDisplayTime(provider.fiveHourFullUntil)} (no approval needed)`
                            : `Resets ${formatDisplayTime(provider.fiveHourResetAt)}`}
                        </small>
                      </div>

                      <WeeklyQuotaTrack provider={provider} />

                      <div className="budgets-provider-card-footer">
                        {provider.paceStatus === 'awaiting-decision' ? (
                          <button
                            type="button"
                            className="primary-button budgets-compact-btn"
                            onClick={() => openPaceDecisionFor(provider.provider)}
                          >
                            Open pace decision
                          </button>
                        ) : provider.paceStatus === 'decided' ? (
                          <div className="budgets-decided-inline">
                            <span className="muted">
                              Decided: <strong>{paceDecisionLabel(provider.activePaceDecision)}</strong>
                              {provider.paceDecisionActor ? ` by ${provider.paceDecisionActor}` : ''}
                            </span>
                            <button
                              type="button"
                              className="secondary-button budgets-compact-btn"
                              onClick={() => openPaceDecisionFor(provider.provider)}
                            >
                              Review decision
                            </button>
                          </div>
                        ) : provider.waitKind === 'timed-wait' ? (
                          <span className="tone-warning">
                            Self-resolving timed wait{provider.nextResetAt ? ` until ${formatDisplayTime(provider.nextResetAt)}` : ''} · No approval needed
                          </span>
                        ) : (
                          <span className="tone-success">Operating within weekly pace allowance</span>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            </div>
          )}

          {activeView === 'decisions' && (
            <div className="budgets-subview" data-testid="budgets-view-decisions">
              <div className="budgets-subview-header">
                <div>
                  <h2>Pending decisions &amp; weekly pace</h2>
                  <p>
                    Open task-scoped budget approvals or record a provider-wide weekly pace decision.
                  </p>
                </div>
                <div className="budgets-segmented" role="tablist" onKeyDown={onTabKeyDown} aria-label="Decision views">
                  <button
                    type="button"
                    {...tabProps('budget-decisions', 'queue', decisionsSubTab === 'queue')}
                    className={decisionsSubTab === 'queue' ? 'is-active' : ''}
                    onClick={() => setDecisionsSubTab('queue')}
                  >
                    Pending queue ({data.pendingDecisions.length})
                  </button>
                  <button
                    type="button"
                    {...tabProps('budget-decisions', 'pace', decisionsSubTab === 'pace')}
                    className={decisionsSubTab === 'pace' ? 'is-active' : ''}
                    onClick={() => setDecisionsSubTab('pace')}
                  >
                    Weekly pace ({awaitingPaceProviders.length > 0 ? 'Action needed' : 'Decided'})
                  </button>
                </div>
              </div>

              <TabPanel group="budget-decisions" tab={decisionsSubTab}>
              {decisionsSubTab === 'queue' ? (
                <EvidenceCard
                  icon="alert"
                  title="Pending budget and quota decisions"
                  meta={
                    <div className="budgets-segmented" role="group" aria-label="Decision kind filter">
                      {(
                        [
                          ['all', `All (${data.pendingDecisions.length})`],
                          ['budget-approval', 'Budget'],
                          ['pace-decision', 'Pace'],
                          ['task-gate', 'Task gate'],
                        ] as const
                      ).map(([kind, label]) => (
                        <button
                          key={kind}
                          type="button"
                          className={decisionKindFilter === kind ? 'is-active' : ''}
                          aria-pressed={decisionKindFilter === kind}
                          onClick={() => setDecisionKindFilter(kind)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  }
                >
                  <DataTable
                    columns={decisionColumns}
                    rows={filteredDecisions}
                    rowKey={(row) => row.id}
                    emptyTitle="No pending decisions"
                    emptyBody="No budget ceiling, weekly pace, or task gate decisions match this filter."
                  />
                </EvidenceCard>
              ) : activePaceTarget ? (
                <EvidenceCard
                  icon="shield"
                  title={`Weekly pace decision · ${activePaceTarget.provider}`}
                  meta={
                    data.providerQuotas.length > 1 ? (
                      <div className="budgets-segmented" role="group" aria-label="Select provider for pace decision">
                        {data.providerQuotas.map((p) => (
                          <button
                            key={p.provider}
                            type="button"
                            className={activePaceTarget.provider === p.provider ? 'is-active' : ''}
                            aria-pressed={activePaceTarget.provider === p.provider}
                            onClick={() => setPaceProvider(p.provider)}
                          >
                            {p.provider}
                          </button>
                        ))}
                      </div>
                    ) : undefined
                  }
                >
                  {(() => {
                    const form = getPaceForm(activePaceTarget);
                    const isMeasured = activePaceTarget.quotaSource === 'provider-reading';
                    return (
                      <div className="budgets-pace-workspace" id={`pace-decision-${activePaceTarget.provider}`}>
                        <div className="budgets-pace-context">
                          <div className="badge-row">
                            <strong className="mono">{activePaceTarget.provider}</strong>
                            <Badge tone={isMeasured ? 'accent' : 'neutral'}>
                              {quotaSourceLabel(activePaceTarget.quotaSource)}
                            </Badge>
                            {paceStatusBadge(activePaceTarget)}
                          </div>
                          <WeeklyQuotaTrack provider={activePaceTarget} />
                        </div>

                        {activePaceTarget.paceStatus === 'decided' ? (
                          <div className="notice info" role="status" data-testid={`pace-decided-${activePaceTarget.provider}`}>
                            <Icon name="check" />
                            <div className="notice-body">
                              <strong>Recorded decision: {paceDecisionLabel(activePaceTarget.activePaceDecision)}</strong>
                              <p>
                                Decided by {activePaceTarget.paceDecisionActor ?? 'supervisor'}
                                {activePaceTarget.paceDecidedAt ? ` at ${formatDisplayTime(activePaceTarget.paceDecidedAt)}` : ''}.
                                {activePaceTarget.paceDecisionReason ? ` Reason: ${activePaceTarget.paceDecisionReason}` : ''}
                              </p>
                            </div>
                          </div>
                        ) : activePaceTarget.paceStatus === 'awaiting-decision' ? (
                          <div className="pace-decision-form">
                            <div className="pace-decision-heading">
                              <Icon name="shield" />
                              <strong>Weekly pace exceeded — select operator decision</strong>
                            </div>

                            <div className="budgets-pace-options" role="radiogroup" aria-label={`Weekly pace choices for ${activePaceTarget.provider}`}>
                              {PACE_DECISION_OPTIONS.map((option) => (
                                <label
                                  key={option.value}
                                  className={`budgets-pace-option ${form.decision === option.value ? 'is-selected' : ''}`}
                                >
                                  <input
                                    type="radio"
                                    name={`pace-decision-${activePaceTarget.provider}`}
                                    value={option.value}
                                    checked={form.decision === option.value}
                                    onChange={() =>
                                      updatePaceForm(activePaceTarget.provider, {
                                        decision: option.value,
                                        notice: null,
                                      })
                                    }
                                  />
                                  <span className="budgets-pace-option-body">
                                    <strong>{option.label}</strong>
                                    <small className="muted">{option.description}</small>
                                  </span>
                                </label>
                              ))}
                            </div>

                            <div className="form-grid">
                              <label className="field">
                                <span>{verifiedActor ? "Verified operator" : "Supervisor"}</span>
                                <input
                                  type="text"
                                  aria-label={`Supervisor for ${activePaceTarget.provider} pace decision`}
                                  placeholder="e.g. lead-dev"
                                  value={form.actor}
                                  readOnly={verifiedActor !== null}
                                  onChange={(e) =>
                                    updatePaceForm(activePaceTarget.provider, {
                                      actor: e.target.value,
                                      notice: null,
                                    })
                                  }
                                />
                              </label>
                              <label className="field">
                                <span>Reason (optional)</span>
                                <input
                                  type="text"
                                  aria-label={`Reason for ${activePaceTarget.provider} pace decision`}
                                  placeholder="Why this pace decision applies"
                                  value={form.reason}
                                  onChange={(e) =>
                                    updatePaceForm(activePaceTarget.provider, {
                                      reason: e.target.value,
                                      notice: null,
                                    })
                                  }
                                />
                              </label>
                            </div>

                            <div className="card-actions">
                              <button
                                type="button"
                                className="primary-button"
                                disabled={form.submitting || Boolean(refreshError)}
                                onClick={() => handlePaceSubmit(activePaceTarget.provider)}
                              >
                                {form.submitting ? 'Saving...' : 'Record pace decision'}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="health-empty-inline" role="status">
                            <Icon name="check" />
                            <div>
                              <strong>Operating within weekly pace allowance</strong>
                              <p>No weekly pace decision is pending for {activePaceTarget.provider}.</p>
                            </div>
                          </div>
                        )}

                        {form.notice && (
                          <div className={`notice ${form.notice.tone}`} role="status">
                            <Icon name={form.notice.tone === 'success' ? 'check' : 'alert'} />
                            <div className="notice-body">
                              <strong>{form.notice.title}</strong>
                              <p>{form.notice.message}</p>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </EvidenceCard>
              ) : null}
              </TabPanel>
            </div>
          )}

          {activeView === 'waits' && (
            <div className="budgets-subview" data-testid="budgets-view-waits">
              <div className="budgets-subview-header">
                <div>
                  <h2>Blocked reservations &amp; waits</h2>
                  <p>
                    Distinguish self-resolving timed waits from blocks that require explicit human approval.
                  </p>
                </div>
                <div className="budgets-segmented" role="group" aria-label="Wait classification filter">
                  {(
                    [
                      ['all', `All waits (${data.blockedReservations.length})`],
                      ['human-approval', `Approval required (${approvalBlocksCount})`],
                      ['timed-wait', `Timed wait (${timedWaitsCount})`],
                    ] as const
                  ).map(([filterKey, label]) => (
                    <button
                      key={filterKey}
                      type="button"
                      className={waitFilter === filterKey ? 'is-active' : ''}
                      aria-pressed={waitFilter === filterKey}
                      onClick={() => setWaitFilter(filterKey)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {filteredWaits.length === 0 ? (
                <StateView
                  kind="empty"
                  title="No blocked reservations"
                  body="No reservations match this wait classification for the selected project scope."
                />
              ) : (
                <div className="budgets-waits-split">
                  <div className="budgets-waits-list" role="listbox" aria-label="Blocked reservations">
                    {filteredWaits.map((row) => {
                      const isSelected = selectedBlock?.id === row.id;
                      const isTimed = row.waitKind === 'timed-wait';
                      return (
                        <button
                          key={row.id}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          className={`budgets-wait-item ${isSelected ? 'is-selected' : ''} ${isTimed ? 'is-timed-wait' : 'is-approval'}`}
                          onClick={() => setSelectedBlockId(row.id)}
                        >
                          <div className="budgets-wait-item-head">
                            <span className="mono">
                              <strong>{row.jiraKey}</strong> · {row.projectKey} · Run {row.run}
                              {row.stepNumber ? ` · Step ${row.stepNumber}` : ''}
                            </span>
                            <Badge tone={isTimed ? 'warning' : 'danger'}>
                              {waitClassificationLabel(row.waitKind)}
                            </Badge>
                          </div>
                          <div className="budgets-wait-item-body">
                            <strong>{budgetBlockReasonLabel(row.reasonCode)}</strong>
                            <span className="muted mono">
                              {row.source === 'budget' ? row.accountId : `${row.provider} (${row.billingMode ?? 'subscription'})`}
                            </span>
                          </div>
                          <div className="budgets-wait-item-foot mono muted">
                            {isTimed && row.retryAfter
                              ? `Auto-resumes after ${formatDisplayTime(row.retryAfter)}`
                              : row.requiredIncreaseMicros !== null
                                ? `Needs +${formatUsdFromMicros(row.requiredIncreaseMicros)} approval`
                                : 'Awaiting operator decision'}
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {selectedBlock && (
                    <section
                      className={`reservation-inspector ${selectedBlock.waitKind === 'timed-wait' ? 'is-timed-wait' : 'is-approval'}`}
                      aria-label="Blocked reservation details"
                      data-testid="reservation-inspector"
                    >
                      <div
                        className={`budgets-inspector-banner ${selectedBlock.waitKind === 'timed-wait' ? 'is-timed-wait' : 'is-approval'}`}
                      >
                        <Icon name={selectedBlock.waitKind === 'timed-wait' ? 'clock' : 'alert'} />
                        <span>
                          {selectedBlock.waitKind === 'timed-wait'
                            ? 'Timed wait — resumes automatically after reset, no human approval required'
                            : 'Human approval required — blocked until an operator decides'}
                        </span>
                      </div>

                      <div className="budgets-inspector-head">
                        <div className="badge-row">
                          <strong className="mono">{selectedBlock.jiraKey}</strong>
                          <span className="muted mono">
                            {selectedBlock.projectKey} · Run {selectedBlock.run}
                            {selectedBlock.stepNumber ? ` · Step ${selectedBlock.stepNumber}` : ''}
                            {selectedBlock.step ? ` (${selectedBlock.step})` : ''}
                          </span>
                        </div>
                        <Badge tone={selectedBlock.waitKind === 'timed-wait' ? 'warning' : 'danger'}>
                          {waitClassificationLabel(selectedBlock.waitKind)}
                        </Badge>
                      </div>

                      <p className="budgets-inspector-summary">{selectedBlock.summary}</p>

                      <dl className="kv-list">
                        <div>
                          <dt>Axis &amp; scope</dt>
                          <dd className="mono">
                            {selectedBlock.source === 'budget'
                              ? `Budget (${selectedBlock.accountId ?? 'account'})`
                              : `Provider capacity (${selectedBlock.provider ?? 'provider'})`}
                          </dd>
                        </div>
                        <div>
                          <dt>Reason</dt>
                          <dd>{budgetBlockReasonLabel(selectedBlock.reasonCode)}</dd>
                        </div>
                        {selectedBlock.requestedMicros !== null && (
                          <div>
                            <dt>Requested / Increase</dt>
                            <dd className="mono">
                              {formatUsdFromMicros(selectedBlock.requestedMicros)}
                              {selectedBlock.requiredIncreaseMicros !== null
                                ? ` (+${formatUsdFromMicros(selectedBlock.requiredIncreaseMicros)} required)`
                                : ''}
                            </dd>
                          </div>
                        )}
                        {selectedBlock.ceilingMicros !== null && (
                          <div>
                            <dt>Committed / Ceiling</dt>
                            <dd className="mono">
                              {formatUsdFromMicros(selectedBlock.committedMicros ?? 0)} / {formatUsdFromMicros(selectedBlock.ceilingMicros)}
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
                        <div>
                          <dt>Recorded</dt>
                          <dd className="mono">{formatDisplayTime(selectedBlock.occurredAt)}</dd>
                        </div>
                      </dl>

                      {!fixture && selectedBlock.source === 'budget' && <BudgetHoldControls key={selectedBlock.id}
                        jiraKey={selectedBlock.jiraKey} run={selectedBlock.run} projectKey={selectedBlock.projectKey}
                        stale={stale} refreshKey={data.generatedAt} onChange={() => setReloadTick(value => value + 1)}/>}
                      <div className="budgets-inspector-actions">
                        {selectedBlock.pendingDecisionHref ? (
                          selectedBlock.pendingDecisionHref.startsWith('#') ? (
                            <button
                              type="button"
                              className="primary-button"
                              onClick={() => openPaceDecisionFor(selectedBlock.provider ?? 'claude-code')}
                            >
                              Open pending decision
                            </button>
                          ) : (
                            <a
                              className="primary-button"
                              href={buildTaskHref(selectedBlock.pendingDecisionHref, query)}
                              onClick={(event) => handleTaskLinkClick(event, selectedBlock.pendingDecisionHref!)}
                            >
                              Open pending decision
                            </a>
                          )
                        ) : (
                          <a
                            className="secondary-button"
                            href={buildTaskHref(selectedBlock.taskHref, query)}
                            onClick={(event) => handleTaskLinkClick(event, selectedBlock.taskHref)}
                          >
                            Open task detail
                          </a>
                        )}
                      </div>
                    </section>
                  )}
                </div>
              )}
            </div>
          )}

          {activeView === 'budgets' && (
            <div className="budgets-subview" data-testid="budgets-view-budgets">
              <div className="budgets-subview-header">
                <div>
                  <h2>Budget hierarchy</h2>
                  <p>
                    Global, project, and task ceilings with reserve buffer and remaining allowance.
                  </p>
                </div>
                <div className="budgets-segmented" role="group" aria-label="Budget account scope filter">
                  {(
                    [
                      ['all', `All (${data.budgetAccounts.length})`],
                      ['attention', `Attention (${attentionAccountsCount})`],
                      ['global', 'Global'],
                      ['project', 'Projects'],
                      ['task', 'Tasks'],
                    ] as const
                  ).map(([scopeKey, label]) => (
                    <button
                      key={scopeKey}
                      type="button"
                      className={budgetScopeTab === scopeKey ? 'is-active' : ''}
                      aria-pressed={budgetScopeTab === scopeKey}
                      onClick={() => setBudgetScopeTab(scopeKey)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <EvidenceCard
                icon="document"
                title="Budget accounts"
                meta={
                  <span className="muted mono">
                    {filteredBudgetAccounts.length} account{filteredBudgetAccounts.length === 1 ? '' : 's'} shown
                  </span>
                }
              >
                <DataTable
                  columns={budgetColumns}
                  rows={filteredBudgetAccounts}
                  rowKey={(row) => row.accountId}
                  highlightRow={(row) => row.exhausted || row.bufferReached}
                  emptyTitle="No budget accounts"
                  emptyBody="No budget accounts match the selected scope filter."
                />
              </EvidenceCard>
            </div>
          )}
          </TabPanel>
        </>
      )}
    </main>
  );
}
