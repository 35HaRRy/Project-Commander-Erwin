import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  decisionOutcomeMessage,
  fixtureModeCopy,
  fixtureQueue,
  fixtureTaskDetail,
  formatElapsed,
  validateDecisionInput,
  type DashboardQueue,
  type DashboardPlan,
  type DashboardQueueItem,
  type DashboardTaskDetail,
} from '../../src/dashboard-ui-contract';
import { readConfig, readQueue, readTask, submitDecision, type DecisionOutcome } from './api';
import { Badge, EvidenceCard, GateBadge, gateLabel, Icon, Shell, StateView, statusTone } from './components';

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
              <p className="split"><strong>CI verification</strong><Badge tone={statusTone(evidence.ci.status)}>{evidence.ci.status}</Badge></p>
              <p>{evidence.ci.detail}</p>
              <p>Verified head: <span className="mono">{evidence.ci.verifiedHeadSha.slice(0, 12)}</span></p>
            </div>
            <div className="inset">
              <p className="split"><strong>Independent review</strong><Badge tone={statusTone(evidence.independentReview.status)}>{evidence.independentReview.status}</Badge></p>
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
              <div className="timeline-outcome"><Badge tone={statusTone(event.outcome)}>{event.outcome}</Badge><span>{displayTime(event.occurredAt)}</span></div>
            </li>
          ))}
        </ol>
      </EvidenceCard>
    </>
  );
}

function OutcomeNotice({ result }: { result: DecisionOutcome }) {
  return (
    <div className={`outcome ${result.status}`} role="status">
      <Icon name={result.status === 'accepted' ? 'check' : 'alert'} />
      <div>
        <strong>{decisionOutcomeMessage(result)}</strong>
        {result.current && (
          <p>
            {result.current.action} by {result.current.actor} at {displayTime(result.current.decidedAt)}
            {result.current.reason ? ` — ${result.current.reason}` : ''}
          </p>
        )}
      </div>
    </div>
  );
}

function DecisionPanel({ detail, fixture, query, onReload }: { detail: DashboardTaskDetail; fixture: string | null; query: URLSearchParams; onReload: () => void }) {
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

  const answeredElsewhere = result?.status === 'duplicate' || result?.status === 'stale';
  const controlsDisabled = submitting || answeredElsewhere || result?.status === 'accepted';
  const chooseAction = (next: 'approve' | 'reject') => {
    setAction(next);
    setError(null);
  };

  return (
    <section className="card decision-panel" aria-labelledby="decision-title">
      <h2 id="decision-title"><Icon name="shield" />Decision required: <span className="accent">{gateLabel(pending.gate)}</span></h2>
      <p>{pending.reason}</p>
      {result && <OutcomeNotice result={result} />}
      <form onSubmit={submit} className="decision-form">
        <label className="field">
          Supervisor actor
          <input name="actor" value={actor} onChange={(event) => setActor(event.target.value)} placeholder="Supervisor used to start the Run" disabled={controlsDisabled} required />
        </label>
        <fieldset disabled={controlsDisabled}>
          <legend>Decision action</legend>
          <div className="action-choice">
            <label className="approve">
              <input type="radio" name="action" value="approve" checked={action === 'approve'} onChange={() => chooseAction('approve')} disabled={controlsDisabled} />
              <Icon name="check" />Approve
            </label>
            <label className="reject">
              <input type="radio" name="action" value="reject" checked={action === 'reject'} onChange={() => chooseAction('reject')} disabled={controlsDisabled} />
              <Icon name="cross" />Reject
            </label>
          </div>
        </fieldset>
        {action === 'reject' && (
          <div className="field">
            <label htmlFor="rejection-reason">Rejection reason</label>
            <textarea
              id="rejection-reason"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              rows={3}
              maxLength={500}
              placeholder="Explain what must be corrected"
              disabled={controlsDisabled}
              aria-required="true"
              aria-describedby="rejection-reason-hint"
            />
            <p id="rejection-reason-hint" className="split"><span>Required for rejections</span><span>{reason.length}/500</span></p>
          </div>
        )}
        {error && <p className="form-error" role="alert"><Icon name="alert" />{error}</p>}
        <div className="card-actions">
          <a className="secondary-button" href={withFixture(query, '/dashboard/')}>Return to queue</a>
          {answeredElsewhere && <button type="button" className="secondary-button" onClick={onReload}>Load current state</button>}
          <button type="submit" className={`primary-button ${action}`} disabled={controlsDisabled}>
            {submitting ? 'Submitting…' : action === 'approve' ? 'Submit approval' : 'Submit rejection'}
          </button>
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
          <Badge tone={statusTone(detail.status)}>{detail.status}</Badge>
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

export default function App() {
  const { path, query, navigate } = useLocation();
  const viewport = query.get('viewport') === 'mobile' ? 'viewport-mobile' : 'viewport-desktop';
  const match = path.match(/^\/dashboard\/tasks\/([A-Z][A-Z0-9_]{1,19}-\d+)\/(\d+)\/?$/);
  const content = match
    ? <TaskDetailPage jiraKey={match[1]} run={Number(match[2])} query={query} />
    : <QueuePage query={query} navigate={navigate} />;
  return (
    <div className={viewport}>
      <Shell queueHref={withFixture(query, '/dashboard/')}>{content}</Shell>
    </div>
  );
}
