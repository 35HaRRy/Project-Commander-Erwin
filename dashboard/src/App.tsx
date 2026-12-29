import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  dashboardThemeTokens,
  TASK_STATUSES,
} from '../../src/dashboard-baseline';
import {
  fixtureModeCopy,
  fixtureNow,
  fixtureQueue,
  fixtureQueueItems,
  fixtureTaskDetail,
  formatElapsed,
  validateDecisionInput,
  type DashboardAction,
  type DashboardPlan,
  type DashboardQueue,
  type DashboardQueueItem,
  type DashboardTaskDetail,
} from '../../src/dashboard-ui-contract';
import { readConfig, readQueue, readTask, submitDecision, type DecisionOutcome } from './api';
import { probeAuthSession, readAuthProviders, type DashboardAuthProvider, type DashboardAuthSession } from './auth-api';
import { AgentsSettingsPage } from './AgentsSettingsPage';
import { BudgetsQuotasPage } from './BudgetsQuotasPage';
import { ProjectHealthPage } from './ProjectHealthPage';
import { RunReportsPage } from './RunReportsPage';
import { SessionsSettingsPage } from './SessionsSettingsPage';
import { EmergencyControlsPage } from './EmergencyControlsPage';
import {
  ApprovalDialog,
  Badge,
  DataTable,
  EvidenceCard,
  formatDisplayTime,
  GateBadge,
  gateLabel,
  Icon,
  OutcomeNotice,
  Shell,
  StateView,
  StatusLabel,
  type DataTableColumn,
  type NavItem,
} from './components';

type LoadState<T> =
  | { status: 'loading'; data: null; error: null }
  | { status: 'ready'; data: T; error: null }
  | { status: 'error'; data: null; error: string };

function loadingState<T>(): LoadState<T> {
  return { status: 'loading', data: null, error: null };
}

function displayTime(value: string): string {
  return formatDisplayTime(value);
}

function useLocation(): { path: string; query: URLSearchParams; navigate: (path: string, query?: URLSearchParams) => void } {
  const [location, setLocation] = useState(() => `${window.location.pathname}${window.location.search}`);
  useEffect(() => {
    const onPop = () => setLocation(`${window.location.pathname}${window.location.search}`);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const navigate = useCallback((path: string, query?: URLSearchParams) => {
    const suffix = query?.toString() ? `?${query!.toString()}` : '';
    window.history.pushState(null, '', `${path}${suffix}`);
    setLocation(`${path}${suffix}`);
  }, []);
  const [path, search] = location.split('?');
  return { path, query: new URLSearchParams(search ?? ''), navigate };
}

function withFixture(query: URLSearchParams, path: string): string {
  const suffix = query.toString() ? `?${query.toString()}` : '';
  return `${path}${suffix}`;
}

function RetryButton({ onRetry }: { onRetry: () => void }) {
  return <button type="button" className="primary-button" onClick={onRetry}><Icon name="retry" />Retry</button>;
}

function QueueCard({ item, oldest, query }: { item: DashboardQueueItem; oldest: boolean; query: URLSearchParams }) {
  const detailPath = `/dashboard/tasks/${encodeURIComponent(item.jiraKey)}/${item.run}`;
  return (
    <article className={`card queue-card${oldest ? ' is-oldest' : ''}`}>
      {oldest && <span className="oldest"><Icon name="clock" />Oldest</span>}
      <div className="badge-row">
        <GateBadge gate={item.gate} />
        <Badge><span className="mono">{item.projectKey}</span></Badge>
        <strong className="mono">{item.jiraKey}</strong>
        <span className="muted">Run {item.run}</span>
      </div>
      <h2>{item.title}</h2>
      <p>{item.reason}</p>
      <dl className="wait-row">
        <div><dt>Elapsed wait</dt><dd className="elapsed">{formatElapsed(item.waitingMs)}</dd></div>
        <div><dt>Requested</dt><dd>{displayTime(item.requestedAt)}</dd></div>
      </dl>
      <footer className="card-actions">
        <a className="primary-button" href={withFixture(query, detailPath)} aria-label={`Inspect evidence for ${item.jiraKey} run ${item.run}`}>
          Inspect evidence<Icon name="chevron" />
        </a>
      </footer>
    </article>
  );
}

function QueuePage({ query, navigate }: { query: URLSearchParams; navigate: (path: string, query?: URLSearchParams) => void }) {
  const project = query.get('project') ?? '';
  const fixture = query.get('fixture');
  const [state, setState] = useState<LoadState<DashboardQueue>>(() => loadingState<DashboardQueue>());
  const [reloadIndex, setReloadIndex] = useState(0);

  useEffect(() => {
    let cancelled = false;
    if (fixture === 'loading') {
      setState(loadingState());
      return () => { cancelled = true; };
    }
    if (fixture === 'error') {
      setState({ status: 'error', data: null, error: fixtureModeCopy.error.body });
      return () => { cancelled = true; };
    }
    if (fixture) {
      setState({ status: 'ready', data: fixtureQueue(fixture === 'empty' ? 'empty' : 'queue', project || undefined), error: null });
      return () => { cancelled = true; };
    }
    setState(loadingState());
    readQueue(project || undefined)
      .then((data) => { if (!cancelled) setState({ status: 'ready', data, error: null }); })
      .catch((error: Error) => { if (!cancelled) setState({ status: 'error', data: null, error: error.message }); });
    return () => { cancelled = true; };
  }, [fixture, project, reloadIndex]);

  const updateProject = (nextProject: string) => {
    const next = new URLSearchParams(query);
    if (nextProject) next.set('project', nextProject);
    else next.delete('project');
    navigate('/dashboard/', next);
  };

  const projects = [...new Set([...(state.data?.projects ?? []), ...(project ? [project] : [])])].sort();

  return (
    <main className="page">
      <header className="page-heading">
        <h1>
          Decisions waiting
          {state.status === 'ready' && <span className="count">{state.data.items.length} pending</span>}
        </h1>
        <p>Review risk-labelled plans and pull request gate approvals.</p>
        <div className="project-filter" role="group" aria-label="Filter by project">
          <Icon name="filter" />
          <span>Project:</span>
          {['', ...projects].map((key) => (
            <button key={key} type="button" aria-pressed={project === key} onClick={() => updateProject(key)}>{key || 'All'}</button>
          ))}
        </div>
      </header>
      {state.status === 'loading' && <StateView kind="loading" title={fixtureModeCopy.loading.title} body={fixtureModeCopy.loading.body} />}
      {state.status === 'error' && (
        <StateView
          kind="error"
          title={fixtureModeCopy.error.title}
          body={state.error || fixtureModeCopy.error.body}
          action={<RetryButton onRetry={() => setReloadIndex((value) => value + 1)} />}
        />
      )}
      {state.status === 'ready' && state.data.items.length === 0 && (
        <StateView
          kind="empty"
          title={fixtureModeCopy.empty.title}
          body={fixtureModeCopy.empty.body}
          action={project ? <button type="button" className="secondary-button" onClick={() => updateProject('')}>Show all projects</button> : undefined}
        />
      )}
      {state.status === 'ready' && state.data.items.length > 0 && (
        <section className="queue-list" aria-label="Pending decisions">
          {state.data.items.map((item, index) => (
            <QueueCard key={`${item.jiraKey}/${item.run}/${item.gate}/${item.decisionRound}`} item={item} oldest={index === 0} query={query} />
          ))}
        </section>
      )}
    </main>
  );
}

function PlanContent({ plan }: { plan: Pick<DashboardPlan['plan'], 'specification' | 'acceptanceCriteria' | 'intendedFiles'> }) {
  return (
    <>
      <h3>Specification</h3>
      <pre>{plan.specification}</pre>
      <h3>Acceptance criteria</h3>
      <ul>{plan.acceptanceCriteria.map((criterion) => <li key={criterion}>{criterion}</li>)}</ul>
      <h3>Intended files</h3>
      <ul className="file-list">{plan.intendedFiles.map((file) => <li key={file}>{file}</li>)}</ul>
    </>
  );
}

function EvidenceSection({ detail }: { detail: DashboardTaskDetail }) {
  const prRound = detail.prApproval?.rounds.find((round) => round.round === detail.prApproval?.currentRound)
    ?? detail.prApproval?.rounds.at(-1);
  const evidence = prRound?.evidence;
  const planSha = detail.plan?.planSha256 ?? evidence?.plan.sha256;
  return (
    <>
      <EvidenceCard icon="document" title="Plan evidence" meta={planSha && <span className="badge neutral mono">SHA {planSha.slice(0, 12)}</span>}>
        {detail.plan ? (
          <div className="inset">
            <p className="split"><span>Agent: <strong>{detail.plan.plannerAgent}</strong></span><span>Mode: <strong>{detail.plan.plannerMode}</strong></span></p>
            <PlanContent plan={detail.plan.plan} />
          </div>
        ) : evidence?.plan ? (
          <div className="inset">
            <p>Recorded in the PR approval evidence</p>
            <PlanContent plan={evidence.plan} />
          </div>
        ) : <p className="inset">No Task plan is recorded for this Run.</p>}
      </EvidenceCard>
      <EvidenceCard icon="pull" title="PR, CI and review evidence">
        {evidence ? (
          <>
            <div className="inset">
              <p className="split">
                <strong>PR #{evidence.pullRequest.number}: {evidence.pullRequest.title}</strong>
                <a href={evidence.pullRequest.url} target="_blank" rel="noreferrer">GitHub<Icon name="external" /></a>
              </p>
              <p>Branch: <span className="mono">{evidence.pullRequest.branch}</span></p>
              <p>Reviewed head: <span className="mono">{evidence.pullRequest.headSha.slice(0, 12)}</span></p>
            </div>
            <div className="inset">
              <p className="split"><strong>CI verification</strong><StatusLabel status={evidence.ci.status} /></p>
              <p>{evidence.ci.detail}</p>
              <p>Verified head: <span className="mono">{evidence.ci.verifiedHeadSha.slice(0, 12)}</span></p>
            </div>
            <div className="inset">
              <p className="split"><strong>Independent review</strong><StatusLabel status={evidence.independentReview.status} /></p>
              <p>{evidence.independentReview.detail}</p>
              <p>Reviewer: {evidence.independentReview.reviewerProvider}</p>
            </div>
          </>
        ) : detail.pendingDecision?.gate === 'plan-approval' ? (
          <div className="inset centered">
            <strong>Plan approval stage</strong>
            <p>PR, CI and review evidence appears when a reviewed PR is waiting.</p>
          </div>
        ) : <p className="inset">No reviewed PR is recorded for this Run.</p>}
      </EvidenceCard>
      <EvidenceCard icon="clock" title="Pipeline timeline">
        <ol className="timeline">
          {detail.timeline.map((event) => (
            <li className="inset" key={`${event.stepNumber}-${event.outcome}-${event.occurredAt}`}>
              <span className="step-number">{event.stepNumber}</span>
              <div className="timeline-detail"><strong>{event.step}</strong><p>{event.detail}</p></div>
              <div className="timeline-outcome"><StatusLabel status={event.outcome} /><span>{displayTime(event.occurredAt)}</span></div>
            </li>
          ))}
        </ol>
      </EvidenceCard>
    </>
  );
}

function DecisionPanel({ detail, fixture, query, onReload }: { detail: DashboardTaskDetail; fixture: string | null; query: URLSearchParams; onReload: () => void }) {
  const pending = detail.pendingDecision;
  const [actor, setActor] = useState('');
  const [action, setAction] = useState<DashboardAction>('approve');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<DecisionOutcome | null>(() => fixture === 'stale' ? {
    status: 'stale',
    current: {
      actor: 'U123456',
      action: 'reject',
      reason: 'Already rejected in Slack',
      decidedAt: '2026-12-16T11:00:00.000Z',
    },
  } : null);
  const bindingKey = pending ? `${pending.gate}:${pending.revision}:${pending.decisionRound}` : null;
  const bindingRef = useRef(bindingKey);

  useEffect(() => {
    if (!bindingKey || bindingRef.current === bindingKey) return;
    bindingRef.current = bindingKey;
    setResult(null);
    setError(null);
    setReason('');
    setAction('approve');
  }, [bindingKey]);

  useEffect(() => {
    if (fixture) return;
    let cancelled = false;
    readConfig()
      .then((config) => { if (!cancelled && config.supervisor) setActor(config.supervisor); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [fixture]);

  if (!pending) {
    return (
      <section className="card decision-panel" aria-labelledby="decision-title">
        <h2 id="decision-title"><Icon name="shield" />No pending decision</h2>
        {result ? <OutcomeNotice result={result} /> : <p>This Task is not waiting for a dashboard decision.</p>}
        <div className="card-actions"><a className="secondary-button" href={withFixture(query, '/dashboard/')}>Return to queue</a></div>
      </section>
    );
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const validation = validateDecisionInput({ action, reason });
    if (validation) {
      setError(validation);
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const outcome = await submitDecision({
        jiraKey: pending.jiraKey,
        run: pending.run,
        executionId: pending.executionId,
        gate: pending.gate,
        revision: pending.revision,
        decisionRound: pending.decisionRound,
        actor,
        action,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
      setResult(outcome);
      if (outcome.status === 'accepted') onReload();
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : 'The decision could not be submitted.');
    } finally {
      setSubmitting(false);
    }
  };

  const chooseAction = (next: DashboardAction) => {
    setAction(next);
    setError(null);
  };

  return (
    <ApprovalDialog
      variant="panel"
      titleId="decision-title"
      subjectLabel={gateLabel(pending.gate)}
      description={pending.reason}
      actor={actor}
      onActorChange={setActor}
      action={action}
      onActionChange={chooseAction}
      reason={reason}
      onReasonChange={setReason}
      error={error}
      submitting={submitting}
      result={result}
      onSubmit={submit}
      onReload={onReload}
      secondaryAction={<a className="secondary-button" href={withFixture(query, '/dashboard/')}>Return to queue</a>}
    />
  );
}

function TaskDetailPage({ jiraKey, run, query }: { jiraKey: string; run: number; query: URLSearchParams }) {
  const fixture = query.get('fixture');
  const [reloadIndex, setReloadIndex] = useState(0);
  const [state, setState] = useState<LoadState<DashboardTaskDetail>>(() => loadingState<DashboardTaskDetail>());

  useEffect(() => {
    let cancelled = false;
    if (fixture === 'loading') {
      setState(loadingState());
      return () => { cancelled = true; };
    }
    if (fixture === 'error') {
      setState({ status: 'error', data: null, error: fixtureModeCopy.error.body });
      return () => { cancelled = true; };
    }
    if (fixture) {
      setState({ status: 'ready', data: fixtureTaskDetail(jiraKey, run), error: null });
      return () => { cancelled = true; };
    }
    if (reloadIndex === 0) setState(loadingState());
    readTask(jiraKey, run)
      .then((data) => { if (!cancelled) setState({ status: 'ready', data, error: null }); })
      .catch((error: Error) => { if (!cancelled) setState({ status: 'error', data: null, error: error.message }); });
    return () => { cancelled = true; };
  }, [fixture, jiraKey, run, reloadIndex]);

  const reload = () => setReloadIndex((value) => value + 1);
  const backLink = <a className="secondary-button back-link" href={withFixture(query, '/dashboard/')}><Icon name="back" />Return to queue</a>;
  if (state.status === 'loading') {
    return <main className="page">{backLink}<StateView kind="loading" title={fixtureModeCopy.loading.title} body={fixtureModeCopy.loading.body} /></main>;
  }
  if (state.status === 'error') {
    return <main className="page">{backLink}<StateView kind="error" title={fixtureModeCopy.error.title} body={state.error} action={<RetryButton onRetry={reload} />} /></main>;
  }
  const detail = state.data;
  const pending = detail.pendingDecision;
  return (
    <main className="page detail-page">
      {backLink}
      <header className="card task-header">
        <p className="visually-hidden">Task detail</p>
        <div className="badge-row">
          <Badge tone="accent"><span className="mono">{detail.projectKey}</span></Badge>
          <strong className="mono">{detail.jiraKey}</strong>
          <span className="muted">Run {detail.run}</span>
          <StatusLabel status={detail.status} />
        </div>
        <h1>{pending?.title ?? `${detail.jiraKey} · Run ${detail.run}`}</h1>
        <p>Current step: <strong>{detail.currentStep ?? 'not started'}</strong>{pending && ` (Round ${pending.decisionRound})`}</p>
        {pending && (
          <dl className="inset wait-grid">
            <div><dt>Elapsed wait</dt><dd className="elapsed"><Icon name="clock" />{formatElapsed(pending.waitingMs)}</dd></div>
            <div><dt>Requested</dt><dd>{displayTime(pending.requestedAt)}</dd></div>
          </dl>
        )}
      </header>
      <DecisionPanel detail={detail} fixture={fixture} query={query} onReload={reload} />
      <EvidenceSection detail={detail} />
    </main>
  );
}

const baselineTableColumns: readonly DataTableColumn<DashboardQueueItem>[] = [
  { key: 'jiraKey', header: 'Task', mono: true, render: (row) => `${row.jiraKey} · Run ${row.run}` },
  { key: 'project', header: 'Project', mono: true, render: (row) => <Badge>{row.projectKey}</Badge> },
  { key: 'gate', header: 'Gate', render: (row) => <GateBadge gate={row.gate} /> },
  { key: 'status', header: 'Status', render: () => <StatusLabel status="Awaiting Human" /> },
  { key: 'wait', header: 'Elapsed wait', align: 'right', render: (row) => <span className="elapsed">{formatElapsed(row.waitingMs)}</span> },
];

function BaselineShowcasePage() {
  const [modalOpen, setModalOpen] = useState(false);
  const [actor, setActor] = useState('supervisor@example.test');
  const [action, setAction] = useState<DashboardAction>('approve');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<DecisionOutcome | null>(null);

  const handleModalSubmit = (event: FormEvent) => {
    event.preventDefault();
    const validation = validateDecisionInput({ action, reason });
    if (validation) {
      setError(validation);
      return;
    }
    setError(null);
    setResult({
      status: 'accepted',
      current: {
        actor: actor || 'supervisor@example.test',
        action,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
        decidedAt: fixtureNow,
      },
    });
  };

  const resetModal = () => {
    setAction('approve');
    setReason('');
    setError(null);
    setResult(null);
  };

  const colorEntries = Object.entries(dashboardThemeTokens.color).slice(0, 12);

  return (
    <main className="page baseline-grid">
      <header className="page-heading">
        <h1>
          Dashboard design baseline
          <span className="count">Classic Dashboard</span>
        </h1>
        <p>Shared theme tokens and reusable React components captured at {displayTime(fixtureNow)}.</p>
      </header>

      <EvidenceCard icon="document" title="Theme tokens (color, type, spacing, radii)">
        <div className="token-grid">
          {colorEntries.map(([key, token]) => (
            <div className="token-swatch" key={key}>
              <span className="token-chip" style={{ background: token.value }} aria-hidden="true" />
              <div className="token-meta">
                <code>{token.cssVar}</code>
                <span>{token.value}</span>
              </div>
            </div>
          ))}
        </div>
        <div className="inset">
          <p className="split">
            <span>Type scale: <strong>{dashboardThemeTokens.type.xs.value} / {dashboardThemeTokens.type.sm.value} / {dashboardThemeTokens.type.md.value} / {dashboardThemeTokens.type.lg.value}</strong></span>
            <span>Spacing: <strong>{dashboardThemeTokens.spacing.space1.value}–{dashboardThemeTokens.spacing.space4.value}</strong></span>
            <span>Radii: <strong>{dashboardThemeTokens.radii.sm.value} / {dashboardThemeTokens.radii.md.value} / {dashboardThemeTokens.radii.lg.value}</strong></span>
          </p>
        </div>
      </EvidenceCard>

      <EvidenceCard icon="shield" title="Status labels and gate badges">
        <div className="badge-row">
          {TASK_STATUSES.map((status) => <StatusLabel key={status} status={status} />)}
        </div>
        <div className="badge-row">
          <GateBadge gate="plan-approval" />
          <GateBadge gate="pr-approval" />
        </div>
      </EvidenceCard>

      <EvidenceCard icon="filter" title="Reusable data table">
        <DataTable
          ariaLabel="Baseline pending decisions table"
          caption="Pending decisions"
          columns={baselineTableColumns}
          rows={fixtureQueueItems}
          rowKey={(row) => `${row.jiraKey}/${row.run}`}
          highlightRow={(row) => row.jiraKey === 'BETA-42'}
        />
        <DataTable
          ariaLabel="Empty data table example"
          columns={baselineTableColumns}
          rows={[]}
          rowKey={(row) => row.jiraKey}
          emptyTitle="No matching rows"
          emptyBody="Filter criteria matched zero synthetic records."
        />
      </EvidenceCard>

      <EvidenceCard
        icon="shield"
        title="Reusable approval dialog"
        meta={
          <button
            type="button"
            className="primary-button"
            onClick={() => {
              resetModal();
              setModalOpen(true);
            }}
          >
            Open approval dialog
          </button>
        }
      >
        <p>Approval controls render either inline in Task detail or as an accessible modal dialog for secondary screens.</p>
      </EvidenceCard>

      <ApprovalDialog
        variant="dialog"
        open={modalOpen}
        subjectLabel="PR approval"
        description={fixtureQueueItems[0].reason}
        actor={actor}
        onActorChange={setActor}
        action={action}
        onActionChange={(next) => { setAction(next); setError(null); }}
        reason={reason}
        onReasonChange={setReason}
        error={error}
        result={result}
        onSubmit={handleModalSubmit}
        onClose={() => setModalOpen(false)}
      />
    </main>
  );
}

function SignInView({ redirectTo }: { redirectTo: string }) {
  const [providers, setProviders] = useState<DashboardAuthProvider[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    readAuthProviders()
      .then((res) => setProviders(res.providers))
      .catch((err: Error) => setError(err.message));
  }, []);

  const enabled = providers.filter((p) => p.enabled);
  const encodedRedirect = encodeURIComponent(redirectTo.startsWith('/dashboard') ? redirectTo : '/dashboard/');

  return (
    <main className="page">
      <header className="page-heading">
        <h1>Sign in to Project Commander Erwin</h1>
        <p>Sign in with a preauthorized GitHub or Google account. Public registration is disabled.</p>
      </header>
      {error && <div className="notice notice-error" role="alert">{error}</div>}
      <EvidenceCard icon="shield" title="Preauthorized OAuth sign-in">
        <div className="card-actions" style={{ justifyContent: 'flex-start', gap: '0.75rem' }}>
          {(enabled.length > 0 ? enabled : [
            { id: 'github', name: 'GitHub', enabled: true },
            { id: 'google', name: 'Google', enabled: true },
          ]).map((provider) => (
            <a
              key={provider.id}
              className="primary-button"
              href={`/api/auth/login/${provider.id}?redirect=${encodedRedirect}`}
            >
              Sign in with {provider.name}
            </a>
          ))}
        </div>
      </EvidenceCard>
    </main>
  );
}

export default function App() {
  const { path, query, navigate } = useLocation();
  const fixture = query.get('fixture');
  const viewport = query.get('viewport') === 'mobile' ? 'viewport-mobile' : 'viewport-desktop';
  const match = path.match(/^\/dashboard\/tasks\/([A-Z][A-Z0-9_]{1,19}-\d+)\/(\d+)\/?$/);
  const isBaseline = /^\/dashboard\/baseline\/?$/.test(path) && fixture === 'baseline';
  const isHealth = /^\/dashboard\/health\/?$/.test(path);
  const isBudgets = /^\/dashboard\/budgets\/?$/.test(path);
  const isReports = /^\/dashboard\/reports\/?$/.test(path);
  const isControls = /^\/dashboard\/controls\/?$/.test(path);
  const isAgentsSettings = /^\/dashboard\/settings\/agents\/?$/.test(path);
  const isSessionsSettings = /^\/dashboard\/settings\/sessions\/?$/.test(path);

  const [authChecked, setAuthChecked] = useState(Boolean(fixture));
  const [authMounted, setAuthMounted] = useState(true);
  const [authSession, setAuthSession] = useState<DashboardAuthSession | null>(null);

  useEffect(() => {
    if (fixture) {
      setAuthChecked(true);
      setAuthMounted(false);
      return;
    }
    let cancelled = false;
    probeAuthSession()
      .then((probe) => {
        if (!cancelled) {
          if (probe.status === 'authenticated') {
            setAuthSession(probe.session);
            setAuthMounted(true);
          } else if (probe.status === 'unmounted') {
            setAuthSession(null);
            setAuthMounted(false);
          } else {
            setAuthSession(null);
            setAuthMounted(true);
          }
          setAuthChecked(true);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setAuthSession(null);
          setAuthMounted(true);
          setAuthChecked(true);
        }
      });
    return () => { cancelled = true; };
  }, [fixture]);

  const queueHref = (isAgentsSettings || isSessionsSettings || isHealth || isBudgets || isReports || isControls) ? '/dashboard/' : withFixture(query, '/dashboard/');
  const healthHref = '/dashboard/health';
  const budgetsHref = '/dashboard/budgets';
  const reportsHref = '/dashboard/reports';
  const controlsHref = '/dashboard/controls';
  const settingsHref = '/dashboard/settings/agents';
  const sessionsHref = '/dashboard/settings/sessions';
  const navItems: readonly NavItem[] = isBaseline
    ? [
        { id: 'queue', label: 'Human queue', href: '/dashboard/?fixture=queue', badge: fixtureQueueItems.length },
        { id: 'health', label: 'Project health', href: '/dashboard/health?fixture=health' },
        { id: 'budgets', label: 'Budgets & Quotas', href: '/dashboard/budgets?fixture=budgets' },
        { id: 'reports', label: 'Reports & Scorecards', href: '/dashboard/reports?fixture=reports' },
        { id: 'agents', label: 'Agents & Subscriptions', href: '/dashboard/settings/agents?fixture=settings' },
        { id: 'baseline', label: 'Design baseline', href: '/dashboard/baseline?fixture=baseline', active: true },
      ]
    : [
        { id: 'queue', label: 'Human queue', href: queueHref, active: !isAgentsSettings && !isSessionsSettings && !isHealth && !isBudgets && !isReports && !isControls },
        { id: 'health', label: 'Project health', href: healthHref, active: isHealth },
        { id: 'budgets', label: 'Budgets & Quotas', href: budgetsHref, active: isBudgets },
        { id: 'reports', label: 'Reports & Scorecards', href: reportsHref, active: isReports },
        { id: 'agents', label: 'Agents & Subscriptions', href: settingsHref, active: isAgentsSettings },
        ...(!fixture || isControls
          ? [{ id: 'controls', label: 'Emergency controls', href: controlsHref, active: isControls }]
          : []),
        ...(!fixture || isSessionsSettings
          ? [{ id: 'sessions', label: 'Sessions & Auth', href: sessionsHref, active: isSessionsSettings }]
          : []),
      ];
  const content = !fixture && !authChecked
    ? <main className="page"><StateView kind="loading" title="Checking session" body="Verifying your authentication session." /></main>
    : !fixture && authMounted && !authSession
      ? <SignInView redirectTo={`${path}${query.toString() ? `?${query.toString()}` : ''}`} />
      : isBaseline
        ? <BaselineShowcasePage />
        : isHealth
          ? <ProjectHealthPage query={query} navigate={navigate} />
          : isBudgets
            ? <BudgetsQuotasPage query={query} navigate={navigate} />
            : isReports
              ? <RunReportsPage query={query} navigate={navigate} />
              : isControls
                ? <EmergencyControlsPage query={query} actorEmail={authSession?.user.email} />
                : isAgentsSettings
                ? <AgentsSettingsPage
                    query={query}
                    defaultProjectKey={
                      authSession && !authSession.user.globalRole
                        ? Object.keys(authSession.user.projectRoles).sort()[0]
                        : undefined
                    }
                  />
                : isSessionsSettings
                  ? <SessionsSettingsPage session={authSession} onSignedOut={() => setAuthSession(null)} />
                  : match
                    ? <TaskDetailPage jiraKey={match[1]} run={Number(match[2])} query={query} />
                    : <QueuePage query={query} navigate={navigate} />;
  return (
    <div className={viewport}>
      <Shell queueHref={queueHref} navItems={navItems}>{content}</Shell>
    </div>
  );
}
