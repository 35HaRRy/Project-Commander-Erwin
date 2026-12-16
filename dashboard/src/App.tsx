import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  decisionOutcomeMessage,
  fixtureModeCopy,
  fixtureQueue,
  fixtureTaskDetail,
  formatElapsed,
  validateDecisionInput,
  type DashboardQueue,
  type DashboardQueueItem,
  type DashboardTaskDetail,
} from '../../src/dashboard-ui-contract';
import { readConfig, readQueue, readTask, submitDecision, type DecisionOutcome } from './api';

type LoadState<T> =
  | { status: 'loading'; data: null; error: null }
  | { status: 'ready'; data: T; error: null }
  | { status: 'error'; data: null; error: string };

function loadingState<T>(): LoadState<T> {
  return { status: 'loading', data: null, error: null };
}

function displayTime(value: string): string {
  return value.replace('T', ' ').replace('.000Z', ' UTC').replace('Z', ' UTC');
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

function Shell({ children, query }: { children: React.ReactNode; query: URLSearchParams }) {
  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href={withFixture(query, '/dashboard/')} aria-label="PC Erwin human queue">
          <span className="brand-mark">E</span>
          <span>
            <strong>PC Erwin</strong>
            <small>Supervision dashboard</small>
          </span>
        </a>
        <nav className="main-nav" aria-label="Dashboard navigation">
          <a className="nav-link active" href={withFixture(query, '/dashboard/')}>Human queue</a>
        </nav>
      </header>
      {children}
    </div>
  );
}

function StateView({ title, body, tone = 'neutral' }: { title: string; body: string; tone?: 'neutral' | 'error' }) {
  return (
    <section className={`state-card ${tone}`} aria-live="polite">
      <h2>{title}</h2>
      <p>{body}</p>
    </section>
  );
}

function gateLabel(item: DashboardQueueItem): string {
  return item.gate === 'plan-approval' ? 'Plan approval' : 'PR approval';
}

function QueueCard({ item, query }: { item: DashboardQueueItem; query: URLSearchParams }) {
  const detailPath = `/dashboard/tasks/${encodeURIComponent(item.jiraKey)}/${item.run}`;
  return (
    <article className="queue-card">
      <div className="queue-card-main">
        <div className="queue-meta">
          <span className={`pill ${item.kind}`}>{gateLabel(item)}</span>
          <span className="project-key">{item.projectKey}</span>
          <span>{item.jiraKey} · Run {item.run}</span>
        </div>
        <h2>{item.title}</h2>
        <p>{item.reason}</p>
        <dl className="wait-grid">
          <div>
            <dt>Elapsed wait</dt>
            <dd className="elapsed">{formatElapsed(item.waitingMs)}</dd>
          </div>
          <div>
            <dt>Requested</dt>
            <dd>{displayTime(item.requestedAt)}</dd>
          </div>
        </dl>
      </div>
      <a className="inspect-link" href={withFixture(query, detailPath)}>Inspect evidence</a>
    </article>
  );
}

function QueuePage({ query, navigate }: { query: URLSearchParams; navigate: (path: string, query?: URLSearchParams) => void }) {
  const project = query.get('project') ?? '';
  const fixture = query.get('fixture');
  const [state, setState] = useState<LoadState<DashboardQueue>>(() => loadingState<DashboardQueue>());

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
  }, [fixture, project]);

  const updateProject = (nextProject: string) => {
    const next = new URLSearchParams(query);
    if (nextProject) next.set('project', nextProject);
    else next.delete('project');
    navigate('/dashboard/', next);
  };

  return (
    <main className="page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">Human queue</p>
          <h1>Decisions waiting for the supervisor</h1>
        </div>
        <label className="project-filter">
          Project
          <select value={project} onChange={(event) => updateProject(event.target.value)} aria-label="Filter by project">
            <option value="">All projects</option>
            {project && !(state.data?.projects ?? []).includes(project) && <option value={project}>{project}</option>}
          {(state.data?.projects ?? []).map((key) => <option key={key} value={key}>{key}</option>)}
          </select>
        </label>
      </div>
      {state.status === 'loading' && <StateView title={fixtureModeCopy.loading.title} body={fixtureModeCopy.loading.body} />}
      {state.status === 'error' && <StateView tone="error" title={fixtureModeCopy.error.title} body={state.error || fixtureModeCopy.error.body} />}
      {state.status === 'ready' && state.data.items.length === 0 && (
        <StateView title={fixtureModeCopy.empty.title} body={fixtureModeCopy.empty.body} />
      )}
      {state.status === 'ready' && state.data.items.length > 0 && (
        <section className="queue-list" aria-label="Pending decisions">
          {state.data.items.map((item) => <QueueCard key={`${item.jiraKey}/${item.run}/${item.gate}/${item.decisionRound}`} item={item} query={query} />)}
        </section>
      )}
    </main>
  );
}

function EvidenceSection({ detail }: { detail: DashboardTaskDetail }) {
  const prRound = detail.prApproval?.rounds.find((round) => round.round === detail.prApproval?.currentRound)
    ?? detail.prApproval?.rounds.at(-1);
  const evidence = prRound?.evidence;
  return (
    <div className="evidence-grid">
      <section className="evidence-card wide">
        <h2>Plan</h2>
        {detail.plan ? (
          <>
            <p className="mono">SHA {detail.plan.planSha256.slice(0, 12)} · {detail.plan.plannerAgent} · {detail.plan.plannerMode}</p>
            <pre>{detail.plan.plan.specification}</pre>
            <h3>Acceptance criteria</h3>
            <ul>{detail.plan.plan.acceptanceCriteria.map((criterion) => <li key={criterion}>{criterion}</li>)}</ul>
            <h3>Intended files</h3>
            <ul className="file-list">{detail.plan.plan.intendedFiles.map((file) => <li key={file}>{file}</li>)}</ul>
          </>
        ) : evidence?.plan ? (
          <>
            <p className="mono">SHA {evidence.plan.sha256.slice(0, 12)} · recorded in the PR approval evidence</p>
            <pre>{evidence.plan.specification}</pre>
            <h3>Acceptance criteria</h3>
            <ul>{evidence.plan.acceptanceCriteria.map((criterion) => <li key={criterion}>{criterion}</li>)}</ul>
            <h3>Intended files</h3>
            <ul className="file-list">{evidence.plan.intendedFiles.map((file) => <li key={file}>{file}</li>)}</ul>
          </>
        ) : <p>No Task plan is recorded for this Run.</p>}
      </section>
      <section className="evidence-card">
        <h2>Pull request</h2>
        {evidence ? (
          <>
            <h3><a href={evidence.pullRequest.url}>#{evidence.pullRequest.number} {evidence.pullRequest.title}</a></h3>
            <p className="mono">{evidence.pullRequest.branch}</p>
            <p>Reviewed head <span className="mono">{evidence.pullRequest.headSha.slice(0, 12)}</span></p>
          </>
        ) : <p>No reviewed PR is attached to this decision.</p>}
      </section>
      <section className="evidence-card">
        <h2>CI</h2>
        {evidence ? (
          <>
            <span className={`status-badge ${evidence.ci.status}`}>{evidence.ci.status}</span>
            <p>{evidence.ci.detail}</p>
            <p className="mono">Verified {evidence.ci.verifiedHeadSha.slice(0, 12)}</p>
          </>
        ) : <p>CI evidence appears when a reviewed PR is waiting.</p>}
      </section>
      <section className="evidence-card">
        <h2>Independent review</h2>
        {evidence ? (
          <>
            <span className={`status-badge ${evidence.independentReview.status}`}>{evidence.independentReview.status}</span>
            <p>{evidence.independentReview.detail}</p>
            <p>Reviewer: {evidence.independentReview.reviewerProvider}</p>
          </>
        ) : <p>Independent review evidence appears when a reviewed PR is waiting.</p>}
      </section>
      <section className="evidence-card wide">
        <h2>Timeline</h2>
        <ol className="timeline">
          {detail.timeline.map((event) => (
            <li key={`${event.stepNumber}-${event.outcome}-${event.occurredAt}`}>
              <span className={`timeline-dot ${event.outcome}`} />
              <div>
                <strong>{event.step}</strong>
                <span>{event.outcome} · {displayTime(event.occurredAt)}</span>
                <p>{event.detail}</p>
              </div>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}

function DecisionPanel({ detail, fixture, query, onDecided }: { detail: DashboardTaskDetail; fixture: string | null; query: URLSearchParams; onDecided: () => void }) {
  const pending = detail.pendingDecision;
  const [actor, setActor] = useState('');
  const [action, setAction] = useState<'approve' | 'reject'>('approve');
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

  const outcomeText = result ? decisionOutcomeMessage(result) : null;

  if (!pending) {
    if (!result) {
      return <StateView title="No pending decision" body="This Task is not waiting for a dashboard decision." />;
    }
    return (
      <section className="decision-panel" aria-labelledby="decision-title">
        <div>
          <p className="eyebrow">Decision submitted</p>
          <h2 id="decision-title">No pending decision</h2>
        </div>
        <div className={`outcome ${result.status}`} role="status">
          <strong>{outcomeText}</strong>
          {result.current && (
            <p>
              {result.current.action} by {result.current.actor} at {displayTime(result.current.decidedAt)}
              {result.current.reason ? ` — ${result.current.reason}` : ''}
            </p>
          )}
        </div>
        <a className="secondary-button" href={withFixture(query, '/dashboard/')}>Return to queue</a>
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
      if (outcome.status === 'accepted') onDecided();
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : 'The decision could not be submitted.');
    } finally {
      setSubmitting(false);
    }
  };

  const controlsDisabled = submitting || result?.status === 'accepted';

  return (
    <section className="decision-panel" aria-labelledby="decision-title">
      <div>
        <p className="eyebrow">Decision required</p>
        <h2 id="decision-title">{gateLabel(pending)}</h2>
        <p>{pending.reason}</p>
      </div>
      {result && (
        <div className={`outcome ${result.status}`} role="status">
          <strong>{outcomeText}</strong>
          {result.current && (
            <p>
              {result.current.action} by {result.current.actor} at {displayTime(result.current.decidedAt)}
              {result.current.reason ? ` — ${result.current.reason}` : ''}
            </p>
          )}
        </div>
      )}
      <form onSubmit={submit} className="decision-form">
        <label>
          Supervisor actor
          <input value={actor} onChange={(event) => setActor(event.target.value)} placeholder="Supervisor used to start the Run" disabled={controlsDisabled} required />
        </label>
        <div className="action-choice" role="radiogroup" aria-label="Decision action">
          <label className={action === 'approve' ? 'selected' : ''}>
            <input type="radio" name="action" value="approve" checked={action === 'approve'} onChange={() => setAction('approve')} disabled={controlsDisabled} />
            Approve
          </label>
          <label className={action === 'reject' ? 'selected' : ''}>
            <input type="radio" name="action" value="reject" checked={action === 'reject'} onChange={() => setAction('reject')} disabled={controlsDisabled} />
            Reject
          </label>
        </div>
        {action === 'reject' && (
          <label>
            Rejection reason
            <textarea value={reason} onChange={(event) => setReason(event.target.value)} rows={3} maxLength={500} placeholder="Explain what must be corrected" disabled={controlsDisabled} required />
          </label>
        )}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="button-row">
          <button type="submit" disabled={controlsDisabled}>{submitting ? 'Submitting…' : `Submit ${action}`}</button>
          <a className="secondary-button" href={withFixture(query, '/dashboard/')}>Return to queue</a>
        </div>
      </form>
    </section>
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

  if (state.status === 'loading') return <main className="page"><StateView title={fixtureModeCopy.loading.title} body={fixtureModeCopy.loading.body} /></main>;
  if (state.status === 'error') return <main className="page"><StateView tone="error" title={fixtureModeCopy.error.title} body={state.error} /></main>;
  const detail = state.data;
  return (
    <main className="page detail-page">
      <a className="back-link" href={withFixture(query, '/dashboard/')}>← Back to human queue</a>
      <header className="task-header">
        <div>
          <p className="eyebrow">Task detail</p>
          <h1>{detail.jiraKey} · Run {detail.run}</h1>
          <p>{detail.projectKey} · {detail.currentStep}</p>
        </div>
        <div className="task-status">
          <span className="status-badge awaiting">{detail.status}</span>
          {detail.pendingDecision && <strong>{formatElapsed(detail.pendingDecision.waitingMs)} waiting</strong>}
        </div>
      </header>
      <DecisionPanel detail={detail} fixture={fixture} query={query} onDecided={() => setReloadIndex((value) => value + 1)} />
      <EvidenceSection detail={detail} />
    </main>
  );
}

export default function App() {
  const { path, query, navigate } = useLocation();
  const viewport = query.get('viewport') === 'mobile' ? 'viewport-mobile' : 'viewport-desktop';
  const match = path.match(/^\/dashboard\/tasks\/([A-Z][A-Z0-9_]{1,19}-\d+)\/(\d+)\/?$/);
  const content = match
    ? <TaskDetailPage jiraKey={match[1]} run={Number(match[2])} query={query} />
    : <QueuePage query={query} navigate={navigate} />;
  return (
    <div className={viewport}>
      <Shell query={query}>{content}</Shell>
    </div>
  );
}
