import { useVerifiedSession, projectFilterForSession } from './operator-session';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  controlConfirmationPhrase,
  resumeChoices,
  type ControlAction,
  type ControlScope,
  type EffectiveDisplayState,
  type ResumeChoice,
} from '../../src/emergency-controls';
import {
  readEmergencyControlsStatus,
  submitAdmitQueuedBatch,
  submitEmergencyControlAction,
  submitEmergencyResume,
  type EmergencyControlsStatusPayload,
} from './emergency-controls-api';
import { Badge, formatDisplayTime, StateView } from './components';

const RESUME_CHOICE_LABELS: Record<ResumeChoice, string> = {
  'resume-from-checkpoint': 'Resume from checkpoint',
  'restart-from-plan': 'Restart from plan',
  'restart-from-beginning': 'Restart from beginning',
  'keep-paused': 'Keep paused',
};

const DISPLAY_STATE_LABELS: Record<EffectiveDisplayState, string> = {
  normal: 'Normal',
  'intake-paused': 'Intake Paused',
  pausing: 'Pausing',
  paused: 'Paused',
  'emergency-stop': 'Emergency Stop',
};

const ACTION_LABELS: Record<ControlAction, string> = {
  'pause-intake': 'Pause Intake',
  'emergency-pause': 'Emergency Pause',
  'emergency-stop': 'Emergency Stop',
  resume: 'Resume',
};

const FIXTURE_STATUS: EmergencyControlsStatusPayload = {
  globalHold: {
    scope: 'global',
    scopeKey: 'global',
    holdType: 'emergency-pause',
    status: 'pausing',
    actor: 'supervisor@example.com',
    reason: 'Investigating upstream provider latency spike',
    activatedAt: '2026-12-29T10:00:00.000Z',
    pausedAt: null,
    liftedAt: null,
    liftedBy: null,
    liftReason: null,
    updatedAt: '2026-12-29T10:01:00.000Z',
  },
  projectHolds: [
    {
      scope: 'project',
      scopeKey: 'ALPHA',
      holdType: 'pause-intake',
      status: 'active',
      actor: 'lead@example.com',
      reason: 'Release window freeze',
      activatedAt: '2026-12-29T09:30:00.000Z',
      pausedAt: null,
      liftedAt: null,
      liftedBy: null,
      liftReason: null,
      updatedAt: '2026-12-29T09:30:00.000Z',
    },
  ],
  effectiveProjects: [
    {
      projectKey: 'ALPHA',
      displayState: 'pausing',
      intakeOpen: false,
      overriddenByGlobal: true,
      activeHold: null,
      globalHold: null,
      projectHold: null,
      visibleReason: 'Global Emergency Pause active: Investigating upstream provider latency spike',
    },
  ],
  pausedRuns: [
    {
      jiraKey: 'ALPHA-42',
      run: 1,
      projectKey: 'ALPHA',
      workflowId: 'lead/ALPHA-42/1',
      executionId: 'exec-1',
      holdScope: 'global',
      holdScopeKey: 'global',
      status: 'paused',
      checkpointStep: 'implement',
      checkpointStepNumber: 5,
      checkpointDetail: 'Paused safely before step 5 (implement)',
      pausedBy: 'supervisor@example.com',
      pauseReason: 'Investigating upstream provider latency spike',
      requestedAt: '2026-12-29T10:00:00.000Z',
      pausedAt: '2026-12-29T10:00:30.000Z',
      resumedAt: null,
      resumedBy: null,
      resumeChoice: null,
      restartedRun: null,
      updatedAt: '2026-12-29T10:00:30.000Z',
      children: [],
    },
  ],
  queuedTasks: [
    {
      jiraKey: 'ALPHA-43',
      run: 1,
      projectKey: 'ALPHA',
      source: 'jira-webhook',
      priority: 'P1',
      priorityRank: 1,
      blockedBy: [],
      payload: {},
      status: 'queued',
      holdReason: 'Global Emergency Pause active: Investigating upstream provider latency spike',
      lastEligibilityReason: null,
      enqueuedAt: '2026-12-29T10:00:45.000Z',
      admittedAt: null,
      admittedWorkflowId: null,
      admittedExecutionId: null,
      updatedAt: '2026-12-29T10:00:45.000Z',
    },
  ],
  recentEvents: [],
};

interface PendingConfirmation {
  action: ControlAction;
  scope: ControlScope;
  scopeKey: string;
}

export function EmergencyControlsPage({
  query,
  actorEmail,
}: {
  query: URLSearchParams;
  actorEmail?: string;
}) {
  const fixture = query.get('fixture');
  const session = useVerifiedSession();
  const projectFilter = projectFilterForSession(session, query.get('project') ?? '');

  const snapshotSessionId = session?.sessionId ?? null;
  const [snapshot, setStatus] = useState<{ project: string; sessionId: string | null; data: EmergencyControlsStatusPayload } | null>(null);
  const status = snapshot?.project === projectFilter && snapshot.sessionId === snapshotSessionId ? snapshot.data : null;
  const requestId = useRef(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [transientRefreshFailure, setTransientRefreshFailure] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; title: string; body: string } | null>(null);

  const [pending, setPending] = useState<PendingConfirmation | null>(null);
  const [enteredActor, setActor] = useState('operator@local');
  const actor = actorEmail ?? enteredActor;
  const [confirmationInput, setConfirmationInput] = useState('');
  const [reasonInput, setReasonInput] = useState('');
  const [defaultChoice, setDefaultChoice] = useState<ResumeChoice>('resume-from-checkpoint');
  const [taskChoices, setTaskChoices] = useState<Record<string, ResumeChoice>>({});
  const [maxAdmitBatch, setMaxAdmitBatch] = useState(3);
  const [submitting, setSubmitting] = useState(false);

  const load = useCallback(async () => {
    const id = ++requestId.current;
    if (fixture) {
      setStatus({ project: projectFilter, sessionId: snapshotSessionId, data: FIXTURE_STATUS });
      setLoading(false);
      setError(null);
      setTransientRefreshFailure(false);
      return;
    }
    setLoading(true);
    try {
      const data = await readEmergencyControlsStatus(projectFilter || undefined);
      if (requestId.current === id) { setStatus({ project: projectFilter, sessionId: snapshotSessionId, data }); setError(null); setTransientRefreshFailure(false); }
    } catch (err) {
      if (requestId.current === id) {
        const code = typeof err === 'object' && err !== null && 'status' in err ? err.status : null;
        setTransientRefreshFailure(err instanceof TypeError || (typeof code === 'number' && code >= 500 && code < 600));
        if (code === 401 || code === 403) { setStatus(null); setPending(null); }
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (requestId.current === id) setLoading(false);
    }
  }, [fixture, projectFilter, snapshotSessionId]);

  useEffect(() => {
    setPending(null);
    setStatus(null);
    setError(null);
    setTransientRefreshFailure(false);
    void load();
    const timer = fixture ? null : window.setInterval(() => void load(), 30_000);
    return () => { requestId.current += 1; if (timer !== null) window.clearInterval(timer); };
  }, [load, fixture]);

  // Only Emergency Stop is monotonic. Weaker holds may replace a stronger
  // hold, and resume/admission may start work. The POST still verifies scope,
  // fresh auth, CSRF and confirmation and discovers current runs server-side.
  const canControl = (action: ControlAction, scope: ControlScope, scopeKey: string) => {
    if (!status || submitting) return false;
    if (!error) return true;
    if (action !== 'emergency-stop' || !transientRefreshFailure || !session?.csrfToken || !session.isFresh || actorEmail !== session.user.email) return false;
    // This is a conservative visibility gate, not the authorization boundary.
    const isAdminRole = (role: string | null | undefined) => role === 'admin' || role === 'owner';
    const globalAdmin = isAdminRole(session.user.globalRole);
    if (scope === 'global') return scopeKey === 'global' && globalAdmin;
    return status.effectiveProjects.some(project => project.projectKey === scopeKey)
      && (globalAdmin || (Object.hasOwn(session.user.projectRoles, scopeKey) && isAdminRole(session.user.projectRoles[scopeKey])));
  };

  const openConfirmation = (action: ControlAction, scope: ControlScope, scopeKey: string) => {
    if (!canControl(action, scope, scopeKey)) return;
    setPending({ action, scope, scopeKey });
    setConfirmationInput('');
    setReasonInput('');
    setNotice(null);
  };

  const handleConfirmSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!pending || !canControl(pending.action, pending.scope, pending.scopeKey)) return;
    const expected = controlConfirmationPhrase(pending.action, pending.scope, pending.scopeKey);
    if (confirmationInput.trim() !== expected) {
      setNotice({
        kind: 'error',
        title: 'Confirmation mismatch',
        body: `Type exact confirmation phrase: ${expected}`,
      });
      return;
    }
    if (fixture) {
      setNotice({
        kind: 'success',
        title: `${ACTION_LABELS[pending.action]} simulated`,
        body: `Confirmed ${expected} in fixture mode.`,
      });
      setPending(null);
      return;
    }

    setSubmitting(true);
    setNotice(null);
    try {
      const basePayload = {
        scope: pending.scope,
        ...(pending.scope === 'project' ? { projectKey: pending.scopeKey } : {}),
        actor: actor.trim() || 'operator@local',
        confirmation: confirmationInput.trim(),
        ...(reasonInput.trim() ? { reason: reasonInput.trim() } : {}),
      };

      if (pending.action === 'resume') {
        await submitEmergencyResume({
          ...basePayload,
          defaultChoice,
          taskChoices,
          maxAdmitBatch,
        });
      } else {
        await submitEmergencyControlAction(pending.action, basePayload);
      }

      setNotice({
        kind: 'success',
        title: `${ACTION_LABELS[pending.action]} applied`,
        body: `Scope ${pending.scope === 'global' ? 'Global' : pending.scopeKey} updated cleanly.`,
      });
      setPending(null);
      await load();
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'status' in err ? err.status : null;
      if (code === 401 || code === 403) {
        requestId.current += 1;
        setLoading(false);
        setStatus(null);
        setPending(null);
        setTransientRefreshFailure(false);
        setError(err instanceof Error ? err.message : String(err));
      }
      setNotice({
        kind: 'error',
        title: `${ACTION_LABELS[pending.action]} failed`,
        body: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleAdmitBatch = async (scope: ControlScope, projectKey?: string) => {
    if (fixture || error) return;
    setSubmitting(true);
    try {
      const result = await submitAdmitQueuedBatch({ scope, projectKey, maxAdmitBatch });
      const admitted = Array.isArray(result.admittedTasks) ? result.admittedTasks.length : 0;
      setNotice({
        kind: 'success',
        title: 'Queued intake evaluated',
        body: `Admitted ${admitted} eligible queued Task(s).`,
      });
      await load();
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'status' in err ? err.status : null;
      if (code === 401 || code === 403) {
        requestId.current += 1;
        setLoading(false);
        setStatus(null);
        setPending(null);
        setTransientRefreshFailure(false);
        setError(err instanceof Error ? err.message : String(err));
      }
      setNotice({
        kind: 'error',
        title: 'Admission evaluation failed',
        body: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSubmitting(false);
    }
  };

  if (loading && !status) {
    return (
      <main className="page">
        <StateView kind="loading" title="Loading emergency controls" body="Fetching active holds, paused Runs, and queued intake." />
      </main>
    );
  }

  if (!status) {
    return (
      <main className="page">
        <StateView kind="error" title="Could not load emergency controls" body={error ?? 'Unknown error'} action={<button type="button" className="primary-button" onClick={() => void load()}>Retry</button>} />
      </main>
    );
  }

  const globalDisplay: EffectiveDisplayState = !status.globalHold
    ? 'normal'
    : status.globalHold.holdType === 'emergency-stop'
      ? 'emergency-stop'
      : status.globalHold.holdType === 'pause-intake'
        ? 'intake-paused'
        : status.globalHold.status === 'pausing'
          ? 'pausing'
          : 'paused';

  const expectedPhrase = pending
    ? controlConfirmationPhrase(pending.action, pending.scope, pending.scopeKey)
    : '';

  return (
    <main className="page">
      <header className="page-header">
        <div>
          <h1>Intake &amp; Emergency Controls</h1>
          <p className="muted">
            Global holds override Project controls. Global Resume preserves independent Project holds. Cancelled Runs are never revived.
          </p>
        </div>
        <button type="button" className="secondary-button" onClick={() => void load()} disabled={submitting}>
          Refresh status
        </button>
      </header>

      {error && <p className="notice notice-error" role="alert">Refresh failed: {error}. Showing last successful snapshot. Refresh before changing controls. Only an authorized Emergency Stop may be requested during a temporary read failure.</p>}
      {notice && (
        <section className="card" role="status" aria-live="polite">
          <div className="badge-row">
            <strong>{notice.title}</strong>
            <Badge>{notice.kind === 'success' ? 'Applied' : 'Error'}</Badge>
          </div>
          <p className="muted">{notice.body}</p>
        </section>
      )}

      <section className="card" aria-label="Global emergency controls">
        <div className="badge-row">
          <h2>Global Scope</h2>
          <Badge>{DISPLAY_STATE_LABELS[globalDisplay]}</Badge>
          {status.globalHold && <span className="muted">By {status.globalHold.actor}</span>}
        </div>
        <p className="muted">
          {status.globalHold?.reason ?? 'All intake and active Runs are operating normally unless a Project hold is active.'}
        </p>
        <div className="card-actions">
          <button type="button" className="secondary-button" disabled={Boolean(error)} onClick={() => openConfirmation('pause-intake', 'global', 'global')}>
            Pause Intake (Global)
          </button>
          <button type="button" className="secondary-button" disabled={Boolean(error)} onClick={() => openConfirmation('emergency-pause', 'global', 'global')}>
            Emergency Pause (Global)
          </button>
          <button type="button" className="danger-button" disabled={!canControl('emergency-stop', 'global', 'global')} onClick={() => openConfirmation('emergency-stop', 'global', 'global')}>
            Emergency Stop (Global)
          </button>
          <button
            type="button"
            className="primary-button"
            onClick={() => openConfirmation('resume', 'global', 'global')}
            disabled={Boolean(error) || (!status.globalHold && status.pausedRuns.length === 0)}
          >
            Resume (Global)
          </button>
        </div>
      </section>

      {pending && (
        <section className="card" aria-label="Control confirmation dialog" role="dialog">
          <h2>
            Confirm {ACTION_LABELS[pending.action]} ({pending.scope === 'global' ? 'Global' : `Project ${pending.scopeKey}`})
          </h2>
          <p className="muted">
            Type <strong className="mono">{expectedPhrase}</strong> to confirm this action.
          </p>
          <form onSubmit={handleConfirmSubmit} className="decision-form">
            <label>
              {actorEmail ? 'Verified operator' : 'Actor'}
              <input
                type="text"
                readOnly={Boolean(actorEmail)}
                value={actor}
                onChange={(e) => setActor(e.target.value)}
                required
              />
            </label>
            <label>
              Confirmation phrase
              <input
                type="text"
                value={confirmationInput}
                onChange={(e) => setConfirmationInput(e.target.value)}
                placeholder={expectedPhrase}
                required
              />
            </label>
            <label>
              Reason
              <input
                type="text"
                value={reasonInput}
                onChange={(e) => setReasonInput(e.target.value)}
                placeholder="Explain why this control action is being taken"
              />
            </label>

            {pending.action === 'resume' && (
              <>
                <label>
                  Default Resume choice for paused Runs
                  <select
                    value={defaultChoice}
                    onChange={(e) => setDefaultChoice(e.target.value as ResumeChoice)}
                  >
                    {resumeChoices.map((choice) => (
                      <option key={choice} value={choice}>{RESUME_CHOICE_LABELS[choice]}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Gradual intake admission batch size
                  <input
                    type="number"
                    min={1}
                    max={50}
                    value={maxAdmitBatch}
                    onChange={(e) => setMaxAdmitBatch(Math.max(1, Math.min(50, Number(e.target.value) || 1)))}
                  />
                </label>
              </>
            )}

            <div className="card-actions">
              <button type="submit" className="primary-button" disabled={!canControl(pending.action, pending.scope, pending.scopeKey)}>
                {submitting ? 'Applying...' : `Confirm ${ACTION_LABELS[pending.action]}`}
              </button>
              <button type="button" className="secondary-button" onClick={() => setPending(null)} disabled={submitting}>
                Cancel
              </button>
            </div>
          </form>
        </section>
      )}

      <section className="card" aria-label="Project scoped controls">
        <h2>Project Scope Status</h2>
        {status.effectiveProjects.length === 0 ? (
          <p className="muted">No Projects registered yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
            <thead>
              <tr>
                <th>Project</th>
                <th>Effective Status</th>
                <th>Authority</th>
                <th>Reason</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {status.effectiveProjects.map((project) => (
                <tr key={project.projectKey}>
                  <td className="mono">{project.projectKey}</td>
                  <td><Badge>{DISPLAY_STATE_LABELS[project.displayState]}</Badge></td>
                  <td>{project.overriddenByGlobal ? 'Global (authoritative)' : project.projectHold ? 'Project hold' : 'None'}</td>
                  <td>{project.visibleReason ?? 'Normal'}</td>
                  <td>
                    <div className="card-actions">
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={Boolean(error)}
                        onClick={() => openConfirmation('pause-intake', 'project', project.projectKey)}
                      >
                        Pause Intake
                      </button>
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={Boolean(error)}
                        onClick={() => openConfirmation('emergency-pause', 'project', project.projectKey)}
                      >
                        Emergency Pause
                      </button>
                      <button
                        type="button"
                        className="danger-button"
                        disabled={!canControl('emergency-stop', 'project', project.projectKey)}
                        onClick={() => openConfirmation('emergency-stop', 'project', project.projectKey)}
                      >
                        Emergency Stop
                      </button>
                      <button
                        type="button"
                        className="primary-button"
                        onClick={() => openConfirmation('resume', 'project', project.projectKey)}
                        disabled={Boolean(error) || project.overriddenByGlobal}
                        title={project.overriddenByGlobal ? 'Lift the active Global hold before resuming this Project' : undefined}
                      >
                        Resume
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card" aria-label="Paused runs and checkpoints">
        <h2>Paused Runs ({status.pausedRuns.length})</h2>
        {status.pausedRuns.length === 0 ? (
          <p className="muted">No Runs are currently pausing or paused.</p>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
            <thead>
              <tr>
                <th>Task / Run</th>
                <th>Project</th>
                <th>Status</th>
                <th>Safe Checkpoint</th>
                <th>Children</th>
                <th>Per-Task Resume Override</th>
              </tr>
            </thead>
            <tbody>
              {status.pausedRuns.map((run) => {
                const key = `${run.jiraKey}#${run.run}`;
                return (
                  <tr key={key}>
                    <td className="mono">{key}</td>
                    <td className="mono">{run.projectKey}</td>
                    <td><Badge>{run.status === 'pausing' ? 'Pausing' : 'Paused'}</Badge></td>
                    <td>{run.checkpointStep ? `Step ${run.checkpointStepNumber ?? '?'}: ${run.checkpointStep}` : 'Waiting for safe checkpoint'}</td>
                    <td>{run.children?.length ?? 0}</td>
                    <td>
                      <select
                        aria-label={`Resume override for ${key}`}
                        value={taskChoices[key] ?? ''}
                        onChange={(e) => {
                          const value = e.target.value as ResumeChoice | '';
                          setTaskChoices((prev) => {
                            const next = { ...prev };
                            if (!value) delete next[key];
                            else next[key] = value;
                            return next;
                          });
                        }}
                      >
                        <option value="">Use default ({RESUME_CHOICE_LABELS[defaultChoice]})</option>
                        {resumeChoices.map((choice) => (
                          <option key={choice} value={choice}>{RESUME_CHOICE_LABELS[choice]}</option>
                        ))}
                      </select>
                    </td>
                  </tr>
                );
              })}
            </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card" aria-label="Queued intake during holds">
        <div className="badge-row">
          <h2>Queued Intake ({status.queuedTasks.length})</h2>
          {status.queuedTasks.length > 0 && !status.globalHold && (
            <button
              type="button"
              className="secondary-button"
              onClick={() => void handleAdmitBatch('global')}
              disabled={submitting || Boolean(error)}
            >
              Admit next batch ({maxAdmitBatch})
            </button>
          )}
        </div>
        {status.queuedTasks.length === 0 ? (
          <p className="muted">No incoming Tasks are waiting in the hold queue.</p>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
            <thead>
              <tr>
                <th>Task / Run</th>
                <th>Project</th>
                <th>Priority</th>
                <th>Source</th>
                <th>Status</th>
                <th>Reason</th>
                <th>Queued At</th>
              </tr>
            </thead>
            <tbody>
              {status.queuedTasks.map((task) => (
                <tr key={`${task.jiraKey}#${task.run}`}>
                  <td className="mono">{task.jiraKey}#{task.run}</td>
                  <td className="mono">{task.projectKey}</td>
                  <td><Badge>{task.priority}</Badge></td>
                  <td>{task.source}</td>
                  <td>{task.status}</td>
                  <td>{task.lastEligibilityReason ?? task.holdReason}</td>
                  <td>{formatDisplayTime(task.enqueuedAt)}</td>
                </tr>
              ))}
            </tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  );
}
