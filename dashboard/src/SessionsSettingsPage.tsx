import { useCallback, useEffect, useState } from 'react';
import {
  listActiveSessions,
  revokeActiveSession,
  signOut,
  type ActiveSessionSummary,
  type DashboardAuthSession,
} from './auth-api';
import { Badge, EvidenceCard, formatDisplayTime, StateView } from './components';

export function SessionsSettingsPage({
  session,
  onSignedOut,
}: {
  session: DashboardAuthSession | null;
  onSignedOut: () => void;
}) {
  const [sessions, setSessions] = useState<ActiveSessionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const active = await listActiveSessions();
      setSessions(active);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load active sessions');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!session) {
      setLoading(false);
      return;
    }
    void load();
  }, [session, load]);

  const handleRevoke = async (sessionId: string, isCurrent: boolean) => {
    setBusyId(sessionId);
    setError(null);
    try {
      await revokeActiveSession(sessionId);
      if (isCurrent) {
        onSignedOut();
        return;
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke session');
    } finally {
      setBusyId(null);
    }
  };

  const handleSignOut = async () => {
    setBusyId('logout');
    try {
      await signOut();
      onSignedOut();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-out failed');
    } finally {
      setBusyId(null);
    }
  };

  if (!session) {
    return (
      <main className="page">
        <StateView kind="empty" title="No active user session" body="Sign in with GitHub or Google to inspect and revoke your sessions." />
      </main>
    );
  }

  const projectRoleEntries = Object.entries(session.user.projectRoles);

  return (
    <main className="page">
      <header className="page-heading">
        <h1>Sessions &amp; Authentication</h1>
        <p>Inspect your verified identity, Project roles, fresh-authentication status, and active browser sessions.</p>
      </header>

      {error && (
        <div className="notice notice-error" role="alert">{error}</div>
      )}

      <EvidenceCard
        icon="shield"
        title="Current identity"
        meta={(
          <button
            type="button"
            className="secondary-button"
            disabled={busyId === 'logout'}
            onClick={() => void handleSignOut()}
          >
            Sign out
          </button>
        )}
      >
        <dl className="wait-row">
          <div><dt>User</dt><dd>{session.user.displayName} ({session.user.email})</dd></div>
          <div><dt>Global role</dt><dd><Badge>{session.user.globalRole ?? 'None (Project-scoped)'}</Badge></dd></div>
          <div>
            <dt>Fresh authentication</dt>
            <dd>
              <Badge>{session.isFresh ? 'Fresh' : 'Re-auth required for critical changes'}</Badge>
              {' '}
              <a className="secondary-button" href="/api/auth/login/github?reauth=1&redirect=/dashboard/settings/sessions">
                Re-auth (GitHub)
              </a>
              {' '}
              <a className="secondary-button" href="/api/auth/login/google?reauth=1&redirect=/dashboard/settings/sessions">
                Re-auth (Google)
              </a>
            </dd>
          </div>
        </dl>
        {projectRoleEntries.length > 0 && (
          <div className="badge-row" style={{ marginTop: '0.75rem' }}>
            {projectRoleEntries.map(([projectKey, role]) => (
              <Badge key={projectKey}><span className="mono">{projectKey}</span>: {role}</Badge>
            ))}
          </div>
        )}
      </EvidenceCard>

      <EvidenceCard icon="clock" title="Active sessions">
        {loading ? (
          <StateView kind="loading" title="Loading sessions" body="Fetching active sessions from the server." />
        ) : sessions.length === 0 ? (
          <StateView kind="empty" title="No active sessions" body="No active browser sessions are currently recorded." />
        ) : (
          <table className="data-table" aria-label="Active sessions">
            <thead>
              <tr>
                <th>Provider</th>
                <th>Client</th>
                <th>Last active</th>
                <th>Expires</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {sessions.map((item) => (
                <tr key={item.sessionId}>
                  <td>
                    <Badge>{item.provider}</Badge>
                    {item.isCurrent && <Badge>Current</Badge>}
                  </td>
                  <td>
                    <div className="mono">{item.ipAddress ?? 'Unknown IP'}</div>
                    <div className="muted">{item.userAgent ?? 'Unknown client'}</div>
                  </td>
                  <td>{formatDisplayTime(item.lastActiveAt)}</td>
                  <td>{formatDisplayTime(item.idleExpiresAt)}</td>
                  <td>
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={busyId === item.sessionId}
                      onClick={() => void handleRevoke(item.sessionId, item.isCurrent)}
                    >
                      {item.isCurrent ? 'Revoke & sign out' : 'Revoke'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </EvidenceCard>
    </main>
  );
}
