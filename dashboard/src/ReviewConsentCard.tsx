import { useEffect, useState } from 'react';
import { describeReviewConsent, type DashboardReviewConsentState } from '../../src/dashboard-agents-contract';
import { grantReviewConsent, readReviewConsent, revokeReviewConsent } from './agents-api';
import { formatDisplayTime, Icon } from './components';

const endReasonLabels = {
  revoked: 'Revoked',
  'second-provider-available': 'Expired: second provider available',
  'interruption-ended': 'Expired: interruption ended',
} as const;

export function ReviewConsentCard({ projectKey, reloadIndex, disabled = false }: { projectKey: string; reloadIndex: number; disabled?: boolean }) {
  const [state, setState] = useState<DashboardReviewConsentState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setState(null);
    setError(null);
    readReviewConsent(projectKey)
      .then((next) => { if (!cancelled) setState(next); })
      .catch((cause: unknown) => { if (!cancelled) setError(cause instanceof Error ? cause.message : 'Review consent could not be loaded.'); });
    return () => { cancelled = true; };
  }, [projectKey, reloadIndex]);

  async function change(action: (key: string) => Promise<DashboardReviewConsentState>) {
    if (disabled || busy) return;
    setBusy(true);
    setError(null);
    try {
      setState(await action(projectKey));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Review consent could not be changed.');
    } finally {
      setBusy(false);
    }
  }

  const current = state?.projectKey === projectKey ? state : null;
  const copy = current && describeReviewConsent(current);
  const held = current?.reviewer.status === 'held' || current?.policyMissing;
  const ended = current?.history.filter((consent) => consent.endReason) ?? [];
  return (
    <section className="card" aria-label="Review consent">
      <h3>Review consent ({projectKey})</h3>
      {error && <p className="form-error" role="alert"><Icon name="alert" />{error}</p>}
      {!current && !error && <p className="muted" role="status">Loading review consent…</p>}
      {current && copy && (
        <>
          <div className={`outcome ${held ? 'invalid' : 'accepted'}`} role="status">
            <Icon name={held ? 'alert' : 'check'} />
            <div><strong>{copy.title}</strong><p>{copy.body}</p></div>
          </div>
          {current.holds.length > 0 && (
            <ul aria-label="Held Runs">
              {current.holds.map((hold) => (
                <li key={`${hold.jiraKey}/${hold.run}`}>{hold.jiraKey} Run {hold.run}, held since {formatDisplayTime(hold.heldAt)}</li>
              ))}
            </ul>
          )}
          {current.activeConsent && (
            <p>Granted by {current.activeConsent.grantedBy} on {formatDisplayTime(current.activeConsent.grantedAt)}.</p>
          )}
          <div className="card-actions">
            {!current.policyMissing && current.reviewer.status === 'held' && current.reviewer.continueAvailable && (
              <button type="button" className="primary-button" disabled={busy || disabled} onClick={() => void change(grantReviewConsent)}>
                Continue
              </button>
            )}
            {current.activeConsent && (
              <button type="button" className="secondary-button" disabled={busy || disabled} onClick={() => void change(revokeReviewConsent)}>
                Revoke consent
              </button>
            )}
          </div>
          {ended.length > 0 && (
            <details>
              <summary>Consent history</summary>
              <ul>
                {ended.map((consent) => (
                  <li key={consent.consentId}>
                    {consent.grantedBy}, {formatDisplayTime(consent.grantedAt)}. {endReasonLabels[consent.endReason!]}
                    {consent.endedBy ? ` by ${consent.endedBy}` : ''}.
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </section>
  );
}
