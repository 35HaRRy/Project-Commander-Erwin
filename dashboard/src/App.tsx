import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type MouseEvent, type RefObject } from 'react';
import {
  fixtureModeCopy,
  formatElapsed,
  validateDecisionInput,
  type DashboardAction,
  type DashboardPlan,
  type DashboardQueue,
  type DashboardQueueItem,
  type DashboardTaskDetail,
} from '../../src/dashboard-ui-contract';
import { type Navigate } from './navigation';
import { RecoveryBoundary } from './RecoveryBoundary';
import { readConfig, readQueue, readTask, submitDecision, type DecisionOutcome } from './api';
import { probeAuthSession, readAuthProviders, type DashboardAuthProvider, type DashboardAuthSession } from './auth-api';
import { VerifiedSessionContext, useVerifiedActor, useVerifiedSession, projectChoices, projectFilterForSession } from './operator-session';
import { useRetainedSnapshot } from './retained-snapshot';
import { PersonalSubscriptionsPage } from './PersonalSubscriptionsPage';
import { AgentsSettingsPage } from './AgentsSettingsPage';
import { AppsDefaultsPage } from './AppsDefaultsPage';
import { BudgetsQuotasPage } from './BudgetsQuotasPage';
import { BudgetHoldControls } from './BudgetHoldControls';
import { ProjectHealthPage } from './ProjectHealthPage';
import { RunReportsPage } from './RunReportsPage';
import { BackupMaintenancePage } from './BackupMaintenancePage';
import { SessionsSettingsPage } from './SessionsSettingsPage';
import { EmergencyControlsPage } from './EmergencyControlsPage';
import {
  baselineNavItems,
  BaselineShowcasePage,
  FIXTURES_ENABLED,
  fixtureQueue,
  fixtureStaleDecisionOutcome,
  fixtureTaskDetail,
  readFixtureSelector,
  withFixtureQuery,
} from './fixtures';
import {
  ApprovalDialog,
  Badge,
  EvidenceCard,
  formatDisplayTime,
  GateBadge,
  gateLabel,
  Icon,
  OutcomeNotice,
  Shell,
  StateView,
  StatusLabel,
  type NavItem,
} from './components';

function displayTime(value: string): string {
  return formatDisplayTime(value);
}

function useLocation(): { path: string; query: URLSearchParams; navigate: Navigate } {
  const readLocation = () => `${window.location.pathname}${window.location.search}`;
  const [location, setLocation] = useState(readLocation);
  useEffect(() => {
    const normalize = () => {
      if (window.location.pathname === '/dashboard') {
        window.history.replaceState(null, '', `/dashboard/${window.location.search}${window.location.hash}`);
      }
      setLocation(readLocation());
    };
    normalize();
    window.addEventListener('popstate', normalize);
    return () => window.removeEventListener('popstate', normalize);
  }, []);
  const navigate = useCallback<Navigate>((path, query, replace = false) => {
    const suffix = query?.toString() ? `?${query.toString()}` : '';
    const target = `${path === '/dashboard' ? '/dashboard/' : path}${suffix}`;
    if (target === readLocation()) return;
    if (replace) window.history.replaceState(null, '', target);
    else window.history.pushState(null, '', target);
    setLocation(target);
  }, []);
  const url = new URL(location, window.location.origin);
  return { path: url.pathname, query: url.searchParams, navigate };
}

function withFixture(query: URLSearchParams, path: string): string {
  return withFixtureQuery(query, path);
}

function RetryButton({ onRetry }: { onRetry: () => void }) {
  return <button type="button" className="primary-button" onClick={onRetry}><Icon name="retry" />Retry</button>;
}

function QueueCard({ item, oldest, query }: { item: DashboardQueueItem; oldest: boolean; query: URLSearchParams }) {
  const detailPath = `/dashboard/tasks/${encodeURIComponent(item.jiraKey)}/${item.run}`;
  return (
    <article className={`card queue-card${oldest ? ' is-oldest' : ''}`}>
      {item.gate === 'rollback-approval' ? <span className="oldest"><Icon name="alert" />Rollback priority</span>
        : oldest && <span className="oldest"><Icon name="clock" />Oldest</span>}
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
  const session = useVerifiedSession();
  const project = projectFilterForSession(session, query.get('project') ?? '');
  const fixture = readFixtureSelector(query);
  const [reloadIndex, setReloadIndex] = useState(0);

  const { state, refreshError } = useRetainedSnapshot<DashboardQueue>(JSON.stringify([fixture, project]), reloadIndex, () => {
    if (fixture === 'loading') return null;
    if (fixture === 'error') throw new Error(fixtureModeCopy.error.body);
    if (fixture) return fixtureQueue(fixture === 'empty' ? 'empty' : 'queue', project || undefined);
    return readQueue(project || undefined);
  }, fixture ? 0 : 30_000);

  const updateProject = (nextProject: string) => {
    const next = new URLSearchParams(query);
    if (nextProject) next.set('project', nextProject);
    else next.delete('project');
    navigate('/dashboard/', next);
  };

  const projects = projectChoices(session, state.data?.projects ?? []);

  return (
    <main className="page">
      <header className="page-heading">
        <h1>
          Decisions waiting
          {state.status === 'ready' && <span className="count">{state.data.items.length} pending</span>}
        </h1>
        <p>{fixture ? 'Review risk-labelled plans and pull request gate approvals.'
          : 'Review pending decisions, including rollback, missing information, dependencies and budgets.'}</p>
        <div className="project-filter" role="group" aria-label="Filter by project">
          <Icon name="filter" />
          <span>Project:</span>
          {['', ...projects].map((key) => (
            <button key={key} type="button" aria-pressed={project === key} onClick={() => updateProject(key)}>{key || 'All'}</button>
          ))}
          {!fixture && <button type="button" aria-label="Refresh decisions" onClick={() => setReloadIndex(value => value + 1)}><Icon name="retry" />Refresh</button>}
        </div>
      </header>
      {refreshError && <p className="notice notice-error" role="alert">Refresh failed: {refreshError}. Showing last successful snapshot.</p>}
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
            <QueueCard key={`${item.jiraKey}/${item.run}/${item.executionId}/${item.gate}/${item.revision}/${item.decisionRound}`} item={item} oldest={index === 0 && item.gate !== 'rollback-approval'} query={query} />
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
  const discussions = detail.independentReview?.rounds?.filter(round => round.review.status === 'needs-discussion') ?? [];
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
        ) : discussions.length ? (
          <div className="inset"><strong>Independent review — Needs Discussion</strong><p>Merge remains on hold until authorized clarification, correction, CI and fresh independent review.</p></div>
        ) : detail.pendingDecision?.gate === 'plan-approval' ? (
          <div className="inset centered">
            <strong>Plan approval stage</strong>
            <p>PR, CI and review evidence appears when a reviewed PR is waiting.</p>
          </div>
        ) : <p className="inset">No reviewed PR is recorded for this Run.</p>}
        {discussions.map(round => <div className="inset" key={round.round}>
          <p><strong>Review round {round.round}: Needs Discussion</strong></p>
          <p>{round.review.summary}</p>
          {round.review.evidence?.changeEvidence?.headSha && <p>Reviewed head: <span className="mono">{round.review.evidence.changeEvidence.headSha}</span></p>}
          {round.discussionDecision && <p>Decision recorded: {round.discussionDecision.action === 'grill' ? 'Clarification supplied' : 'Rejected'}</p>}
          <ul>{round.review.findings.map((finding, index) => <li key={index}>
            <strong>{finding.severity}</strong> at <span className="mono">{finding.location.path}{finding.location.line ? `:${finding.location.line}` : ''}</span>: {finding.detail}
          </li>)}</ul>
        </div>)}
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

// Ephemeral draft above the page recovery boundary. Nothing is persisted to
// browser storage; route/session changes discard it and a new revision resets it.
interface DecisionDraft {
  bindingKey: string;
  enteredActor: string;
  action: DashboardAction;
  reason: string;
  result: DecisionOutcome | null;
  inFlight: boolean;
  uncertain: boolean;
  uncertainAfter: number | null;
}

function DecisionPanel({ detail, fixture, query, onReload, stale, draftRef, readStartedAt }: {
  detail: DashboardTaskDetail; fixture: string | null; query: URLSearchParams; onReload: () => void; stale: boolean; draftRef: RefObject<DecisionDraft | null>; readStartedAt: number;
}) {
  const pending = detail.pendingDecision;
  const bindingKey = pending ? `${pending.executionId}:${pending.gate}:${pending.revision}:${pending.decisionRound}` : null;
  const restored = bindingKey && draftRef.current?.bindingKey === bindingKey ? draftRef.current : null;
  const verifiedActor = useVerifiedActor();
  const [enteredActor, setActor] = useState(restored?.enteredActor ?? '');
  const actor = verifiedActor ?? enteredActor;
  const [action, setAction] = useState<DashboardAction>(restored?.action ?? pending?.actions[0] ?? 'approve');
  const [reason, setReason] = useState(restored?.reason ?? '');
  const [error, setError] = useState<string | null>(null);
  const [configError, setConfigError] = useState(false);
  const [configRetry, setConfigRetry] = useState(0);
  const submittingRef = useRef(false);
  const [awaitingReconciliation, setAwaitingReconciliation] = useState(Boolean(restored?.uncertain || restored?.inFlight));
  const reconciliationBarrier = useRef<number | null>(restored?.uncertain || restored?.inFlight ? performance.now() : null);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<DecisionOutcome | null>(() => restored?.result ?? (fixture === 'stale' ? fixtureStaleDecisionOutcome() : null));
  const bindingRef = useRef(bindingKey);
  function saveDraft(patch: Partial<Omit<DecisionDraft, 'bindingKey'>>) {
    if (!bindingKey) return;
    const current = draftRef.current?.bindingKey === bindingKey ? draftRef.current : {
      bindingKey, enteredActor, action, reason, result, inFlight: false, uncertain: false, uncertainAfter: null,
    };
    draftRef.current = { ...current, ...patch };
  }

  useEffect(() => {
    if (!bindingKey || bindingRef.current === bindingKey) return;
    bindingRef.current = bindingKey;
    if (draftRef.current?.bindingKey !== bindingKey) draftRef.current = null;
    setResult(null);
    setError(null);
    setAwaitingReconciliation(false);
    reconciliationBarrier.current = null;
    setReason('');
    setAction(pending?.actions[0] ?? 'approve');
  }, [bindingKey, pending]);

  useEffect(() => {
    if (awaitingReconciliation && !stale && reconciliationBarrier.current !== null && readStartedAt > Math.max(reconciliationBarrier.current,
        draftRef.current?.bindingKey === bindingKey ? draftRef.current.uncertainAfter ?? 0 : 0)
        && !(draftRef.current?.bindingKey === bindingKey && draftRef.current.inFlight)) {
      reconciliationBarrier.current = null;
      if (draftRef.current?.bindingKey === bindingKey) {
        draftRef.current.uncertain = false;
        draftRef.current.uncertainAfter = null;
        if (draftRef.current.result) setResult(draftRef.current.result);
      }
      setAwaitingReconciliation(false);
      setError(null);
    }
  }, [readStartedAt, stale, awaitingReconciliation, bindingKey, draftRef]);

  useEffect(() => {
    if (fixture || verifiedActor) return;
    let cancelled = false;
    setConfigError(false);
    readConfig()
      .then((config) => { if (!cancelled && config.supervisor) setActor(current => current || config.supervisor || ''); })
      .catch(() => { if (!cancelled) setConfigError(true); });
    return () => { cancelled = true; };
  }, [fixture, verifiedActor, configRetry]);

  if (!pending) {
    return (
      <section className="card decision-panel" aria-labelledby="decision-title">
        <h2 id="decision-title"><Icon name="shield" />No pending decision</h2>
        {result ? <OutcomeNotice result={result} /> : <p>This Task is not waiting for a dashboard decision.</p>}
        <div className="card-actions"><a className="secondary-button" href={withFixture(query, '/dashboard/')}>Return to queue</a></div>
      </section>
    );
  }

  if (pending.kind === 'budget-hold') {
    return (
      <section className="card decision-panel" aria-labelledby="decision-title">
        <h2 id="decision-title"><Icon name="shield" />Decision required: Budget hold</h2>
        <p>{pending.reason}</p>
        <BudgetHoldControls
          jiraKey={pending.jiraKey} run={pending.run} projectKey={pending.projectKey}
          refreshKey={detail.generatedAt} stale={stale} onChange={onReload}
          expectedCheckpointId={pending.revision} expectedExecutionId={pending.executionId}
        />
        <div className="card-actions"><a className="secondary-button" href={withFixture(query, '/dashboard/')}>Return to queue</a></div>
      </section>
    );
  }

  // A changing revision must never submit a selection from the previous gate.
  const selectedAction = pending.actions.includes(action) ? action : pending.actions[0];

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (stale || awaitingReconciliation || submittingRef.current || result?.status === 'accepted' || result?.status === 'duplicate' || result?.status === 'stale' || !pending.actions.includes(selectedAction) || bindingRef.current !== bindingKey) return;
    const validation = validateDecisionInput({ action: selectedAction, reason });
    if (validation) {
      setError(validation);
      return;
    }
    setError(null);
    submittingRef.current = true;
    saveDraft({ action, reason, enteredActor, result: null, inFlight: true, uncertain: false, uncertainAfter: null });
    const submittedDraft = draftRef.current;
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
        action: selectedAction,
        ...((selectedAction === 'grill' || selectedAction === 'reject') && reason.trim() ? { reason: reason.trim() } : {}),
      });
      if (draftRef.current === submittedDraft && submittedDraft) submittedDraft.result = outcome;
      if (bindingRef.current === bindingKey) {
        setResult(outcome);
        if (outcome.status === 'accepted') onReload();
      }
    } catch (submitError) {
      if (bindingRef.current === bindingKey) {
        const status = (submitError as { status?: number } | null)?.status;
        if (typeof status !== 'number' || status >= 500) {
          if (draftRef.current === submittedDraft && submittedDraft) {
            submittedDraft.uncertain = true;
            submittedDraft.uncertainAfter = performance.now();
          }
          // A poll begun before the ambiguous failure may finish afterward and
          // still observe an earlier state. Only a subsequent successful read
          // *started* after this barrier permits a new human submission.
          reconciliationBarrier.current = performance.now();
          setAwaitingReconciliation(true);
        }
        setError(submitError instanceof Error ? submitError.message : 'The decision could not be submitted.');
      }
    } finally {
      if (draftRef.current === submittedDraft && submittedDraft) submittedDraft.inFlight = false;
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const chooseAction = (next: DashboardAction) => {
    setAction(next);
    saveDraft({ action: next });
    setError(null);
  };

  return (
    <ApprovalDialog
      variant="panel"
      titleId="decision-title"
      subjectLabel={gateLabel(pending.gate)}
      reviewDiscussion={pending.gate === 'review-discussion'}
      description={pending.reason}
      actor={actor}
      onActorChange={next => { setActor(next); saveDraft({ enteredActor: next }); }}
      verifiedActor={verifiedActor !== null}
      disabled={stale || awaitingReconciliation}
      action={selectedAction}
      actions={pending.actions}
      onActionChange={chooseAction}
      reason={reason}
      onReasonChange={next => { setReason(next); saveDraft({ reason: next }); }}
      error={error}
      submitting={submitting}
      result={result}
      onSubmit={submit}
      onReload={onReload}
      secondaryAction={<>
        {awaitingReconciliation && <button type="button" className="secondary-button" onClick={onReload}>Load current state</button>}
        {configError && <span role="alert" className="notice notice-error">Configuration unavailable. <button type="button" className="secondary-button" onClick={() => setConfigRetry(value => value + 1)}>Retry configuration</button></span>}
        {(pending.gate === 'dependency-approval' || pending.gate === 'rollback-approval') && (
          <a className="secondary-button" href={pending.evidenceUrl} target="_blank" rel="noreferrer">Open decision evidence</a>
        )}
        <a className="secondary-button" href={withFixture(query, '/dashboard/')}>Return to queue</a>
      </>}
    />
  );
}

function TaskDetailPage({ jiraKey, run, query, draftRef }: { jiraKey: string; run: number; query: URLSearchParams; draftRef: RefObject<DecisionDraft | null> }) {
  const fixture = readFixtureSelector(query);
  const [reloadIndex, setReloadIndex] = useState(0);
  const [evidenceFailed, setEvidenceFailed] = useState(false);
  const { state, refreshError, readStartedAt } = useRetainedSnapshot<DashboardTaskDetail>(JSON.stringify([fixture, jiraKey, run]), reloadIndex, () => {
    if (fixture === 'loading') return null;
    if (fixture === 'error') throw new Error(fixtureModeCopy.error.body);
    if (fixture) return fixtureTaskDetail(jiraKey, run);
    return readTask(jiraKey, run);
  }, fixture ? 0 : 30_000);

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
      {!fixture && <button type="button" className="secondary-button" onClick={reload}>Refresh decision</button>}
      {refreshError && <p className="notice notice-error" role="alert">Refresh failed: {refreshError}. Showing last successful snapshot. <button type="button" className="secondary-button" onClick={reload}>Retry refresh</button></p>}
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
      <DecisionPanel key={`${jiraKey}/${run}`} detail={detail} fixture={fixture} query={query} onReload={reload} stale={refreshError !== null || evidenceFailed} draftRef={draftRef} readStartedAt={readStartedAt} />
      <RecoveryBoundary key={`${jiraKey}/${run}/evidence`} title="Evidence unavailable" resetOn={detail} onRetry={reload} onFailed={() => setEvidenceFailed(true)} onRecovered={() => setEvidenceFailed(false)}><EvidenceSection detail={detail} /></RecoveryBoundary>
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
  const fixture = readFixtureSelector(query);
  const viewport = query.get('viewport') === 'mobile' ? 'viewport-mobile' : 'viewport-desktop';
  const match = path.match(/^\/dashboard\/tasks\/([A-Z][A-Z0-9_]{1,19}-\d+)\/(\d+)\/?$/);
  const isBaselinePath = /^\/dashboard\/baseline\/?$/.test(path);
  const isBaseline = FIXTURES_ENABLED && isBaselinePath && fixture === 'baseline';
  // The known design-preview route falls back to live queue outside fixture mode.
  // Unrecognized paths still render the accessible not-found page.
  const isQueue = /^\/dashboard\/?$/.test(path) || (isBaselinePath && !isBaseline);
  const isHealth = /^\/dashboard\/health\/?$/.test(path);
  const isBudgets = /^\/dashboard\/budgets\/?$/.test(path);
  const isMaintenance = /^\/dashboard\/maintenance\/?$/.test(path);
  const isReports = /^\/dashboard\/reports\/?$/.test(path);
  const isControls = /^\/dashboard\/controls\/?$/.test(path);
  const isAgentsSettings = /^\/dashboard\/settings\/agents\/?$/.test(path);
  const isAppsDefaults = /^\/dashboard\/settings\/apps\/?$/.test(path);
  const isPersonalProfile = /^\/dashboard\/settings\/profile\/?$/.test(path);
  const isSessionsSettings = /^\/dashboard\/settings\/sessions\/?$/.test(path);

  const [authChecked, setAuthChecked] = useState(Boolean(fixture));
  const [authMounted, setAuthMounted] = useState(true);
  const [authSession, setAuthSession] = useState<DashboardAuthSession | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authRetry, setAuthRetry] = useState(0);
  const decisionDraft = useRef<DecisionDraft | null>(null);
  const draftScope = JSON.stringify([path, fixture, authSession?.user.userId, authSession?.sessionId]);
  const previousDraftScope = useRef(draftScope);
  if (previousDraftScope.current !== draftScope) {
    decisionDraft.current = null;
    previousDraftScope.current = draftScope;
  }


  useEffect(() => {
    if (fixture) {
      setAuthChecked(true);
      setAuthMounted(false);
      return;
    }
    let cancelled = false;
    setAuthChecked(false);
    setAuthError(null);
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
      .catch((error: unknown) => {
        if (!cancelled) {
          setAuthError(error instanceof Error ? error.message : 'Session check unavailable');
          setAuthSession(null);
          setAuthMounted(true);
          setAuthChecked(true);
        }
      });
    return () => { cancelled = true; };
  }, [fixture, authRetry]);

  const queueHref = (isAgentsSettings || isAppsDefaults || isSessionsSettings || isHealth || isBudgets || isReports || isControls) ? '/dashboard/' : withFixture(query, '/dashboard/');
  const healthHref = '/dashboard/health';
  const budgetsHref = '/dashboard/budgets';
  const reportsHref = '/dashboard/reports';
  const controlsHref = '/dashboard/controls';
  const settingsHref = '/dashboard/settings/agents';
  const sessionsHref = '/dashboard/settings/sessions';
  const navItems: readonly NavItem[] = isBaseline
    ? baselineNavItems()
    : [
        { id: 'queue', label: 'Human queue', href: queueHref, active: isQueue || Boolean(match) },
        { id: 'health', label: 'Project health', href: healthHref, active: isHealth },
        { id: 'budgets', label: 'Budgets & Quotas', href: budgetsHref, active: isBudgets },
        { id: 'reports', label: 'Reports & Scorecards', href: reportsHref, active: isReports },
        { id: 'agents', label: 'Agents & Subscriptions', href: settingsHref, active: isAgentsSettings },
        ...(!fixture || isControls
          ? [{ id: 'controls', label: 'Emergency controls', href: controlsHref, active: isControls }]
          : []),
        ...(!fixture && ['admin','owner'].includes(authSession?.user.globalRole ?? '')
          ? [{ id: 'backups', label: 'Backup assurance', href: '/dashboard/maintenance', active: isMaintenance }]
          : []),
        ...(!fixture || isAppsDefaults
          ? [{ id: 'apps-defaults', label: 'Apps defaults', href: '/dashboard/settings/apps', active: isAppsDefaults }]
          : []),
        ...(!fixture || isPersonalProfile ? [{id:'profile',label:'User Profile',href:'/dashboard/settings/profile',active:isPersonalProfile}] : []),
        ...(!fixture || isSessionsSettings
          ? [{ id: 'sessions', label: 'Sessions & Auth', href: sessionsHref, active: isSessionsSettings }]
          : []),
      ];
  const content = !fixture && !authChecked
    ? <main className="page"><StateView kind="loading" title="Checking session" body="Verifying your authentication session." /></main>
    : !fixture && authError
      ? <main className="page"><StateView kind="error" title="Session check unavailable" body={authError} action={<RetryButton onRetry={() => setAuthRetry(value => value + 1)} />} /></main>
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
              : isMaintenance
                ? <BackupMaintenancePage />
                : isControls
                ? <EmergencyControlsPage query={query} actorEmail={authSession?.user.email} />
                : isAgentsSettings
                ? <AgentsSettingsPage
                    query={query}
                    navigate={navigate}
                    defaultProjectKey={
                      authSession && !authSession.user.globalRole
                        ? Object.keys(authSession.user.projectRoles).sort()[0]
                        : undefined
                    }
                  />
                : isAppsDefaults
                  ? <AppsDefaultsPage key={authSession?.sessionId ?? 'no-session'} />
                  : isPersonalProfile ? <PersonalSubscriptionsPage key={authSession?.sessionId??'no-session'}/>
                  : isSessionsSettings
                  ? <SessionsSettingsPage session={authSession} onSignedOut={() => setAuthSession(null)} />
                  : match
                    ? <TaskDetailPage key={`${match[1]}/${match[2]}`} jiraKey={match[1]} run={Number(match[2])} query={query} draftRef={decisionDraft} />
                    : isQueue
                      ? <QueuePage query={query} navigate={navigate} />
                      : <main className="page"><h1>Page not found</h1><p>The requested dashboard route does not exist.</p><a href="/dashboard/" className="primary-button">Return to Human queue</a></main>;
  // Use native links for modified clicks, external URLs, downloads, and new tabs.
  const followDashboardLink = (event: MouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const anchor = (event.target as HTMLElement).closest<HTMLAnchorElement>('a[href]');
    if (!anchor || anchor.hasAttribute('download') || (anchor.target && anchor.target !== '_self')) return;
    const url = new URL(anchor.href);
    const dashboardRoute = /^\/dashboard(?:\/(?:health|budgets|reports|controls|baseline|settings\/(?:agents|apps|sessions|profile)|tasks\/[A-Z][A-Z0-9_]{1,19}-\d+\/\d+))?\/?$/;
    if (url.origin !== window.location.origin || !dashboardRoute.test(url.pathname) || url.hash) return;
    if (readFixtureSelector(url.searchParams) !== fixture) return;
    event.preventDefault();
    navigate(url.pathname, url.searchParams);
  };
  const lastFocusedPath = useRef(path);
  useLayoutEffect(() => {
    if (lastFocusedPath.current === path) return;
    lastFocusedPath.current = path;
    // Loading states may not have a heading yet. Reset scroll immediately,
    // then wait for the destination heading without relying on App re-renders.
    window.scrollTo(0, 0);
    const focusHeading = () => {
      const heading = document.querySelector<HTMLElement>('.app-shell > main h1');
      if (!heading) return false;
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
      return true;
    };
    if (focusHeading()) return;
    const shell = document.querySelector('.app-shell');
    if (!shell) return;
    const observer = new MutationObserver(() => {
      if (focusHeading()) observer.disconnect();
    });
    observer.observe(shell, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [path]);
  return (
    <div className={viewport} onClick={followDashboardLink}>
      <VerifiedSessionContext.Provider value={fixture ? null : authSession}><Shell queueHref={queueHref} navItems={navItems}><RecoveryBoundary key={path} title="Page unavailable">{content}</RecoveryBoundary></Shell></VerifiedSessionContext.Provider>
    </div>
  );
}
