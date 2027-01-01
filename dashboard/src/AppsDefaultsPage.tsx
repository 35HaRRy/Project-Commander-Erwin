import { useState } from 'react';
import { appsPolicyFields, type AppsPolicy, type AppsPolicyField, type EffectiveAppsPolicy } from '../../src/apps-defaults';
import type { AppsVersion, ExistingAppsControls } from '../../src/apps-defaults-store';
import { useVerifiedSession } from './operator-session';
import { getCsrfToken } from './auth-api';

interface PolicyView {
  scopeKey: string; revision: string | null; globalRevision: string | null;
  policy: AppsPolicy; effective: EffectiveAppsPolicy; existing: ExistingAppsControls; history: AppsVersion[];
}
interface PolicyPreview {
  revision: string; impacts: { scopeKey: string; before: EffectiveAppsPolicy; after: EffectiveAppsPolicy; existing: ExistingAppsControls }[];
}
type Candidate = { policy: AppsPolicy } | { restoreVersion: string } | { restoreDefaults: true };
const labels: Record<AppsPolicyField, string> = {
  monthlyBudgetMicros: 'Project monthly budget cap (micro-USD)',
  taskBudgetMicros: 'Task budget cap (micro-USD)',
  projectWip: 'Project WIP cap',
  maxChildren: 'Children per plan cap',
  childConcurrency: 'Parallel children cap',
  priorityFloor: 'Queue priority floor (0 highest, 4 lowest)',
  conflictPolicy: 'Conflict policy',
};
const human = (value: unknown) => value === null || value === undefined ? 'Existing controls' : String(value);
const scopeLabel = (scope: string) => scope || 'Apps defaults';

async function request<T>(scope: string, method = 'GET', body?: unknown, preview = false): Promise<T> {
  const url = '/api/dashboard/apps-defaults' + (scope ? '/projects/' + encodeURIComponent(scope) : '') + (preview ? '/preview' : '');
  const headers: Record<string, string> = {};
  if (method !== 'GET') {
    const csrf = await getCsrfToken();
    if (!csrf) throw new Error('Sign in again before changing settings.');
    headers['x-csrf-token'] = csrf;
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(url, { method, credentials:'same-origin', headers, ...(body ? {body:JSON.stringify(body)} : {}) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof result.message === 'string' ? result.message : 'Apps settings request failed.');
  return result as T;
}
const blankDraft = (): Record<AppsPolicyField, string> => Object.fromEntries(appsPolicyFields.map(key => [key, ''])) as Record<AppsPolicyField, string>;
function draftOf(policy: AppsPolicy) {
  const draft = blankDraft();
  for (const key of appsPolicyFields) if (policy[key] !== undefined) draft[key] = String(policy[key]);
  return draft;
}
function draftPolicy(draft: Record<AppsPolicyField, string>): AppsPolicy {
  return Object.fromEntries(appsPolicyFields.filter(key => draft[key] !== '').map(key =>
    [key, key === 'conflictPolicy' ? draft[key] : Number(draft[key])]));
}

function ExistingControls({ value }: {value?: ExistingAppsControls}) {
  if (!value) return null;
  return <p className="muted">Existing controls: global WIP {value.globalWip}, Project WIP {value.projectWip};
    monthly budget ceiling {human(value.monthlyBudgetCeilingMicros)}, Task default {human(value.taskBudgetDefaultMicros)} micro-USD.
    Task-specific approvals, buffers, module limits and holds are enforced separately.</p>;
}

function Sources({ effective }: {effective: EffectiveAppsPolicy}) {
  return <dl>{appsPolicyFields.map(key => <div key={key}><dt>{labels[key]}</dt>
    <dd>{human(effective[key].value)} <span className="muted">({effective[key].source})</span></dd></div>)}</dl>;
}

export function AppsDefaultsPage() {
  const session = useVerifiedSession();
  const [scope, setScope] = useState(session?.user.globalRole ? '' : Object.keys(session?.user.projectRoles ?? {}).sort()[0] ?? '');
  const [view, setView] = useState<PolicyView | null>(null);
  const [draft, setDraft] = useState(blankDraft);
  const [preview, setPreview] = useState<{ result: PolicyPreview; candidate: Candidate; scope: string } | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const canWrite = Boolean(session && (
    ['admin','owner'].includes(session.user.globalRole ?? '') ||
    (scope && ['admin','owner'].includes(session.user.projectRoles[scope] ?? ''))
  ));
  const clearPreview = () => { setPreview(null); setConfirmed(false); };
  const action = async (operation: () => Promise<void>) => {
    setBusy(true); setNotice('');
    try { await operation(); } catch (error) {
      clearPreview();
      setNotice(error instanceof Error ? error.message : 'Operation failed.');
    } finally { setBusy(false); }
  };
  const load = async (selected: string) => {
    setView(null); clearPreview();
    const result = await request<PolicyView>(selected);
    setView(result); setDraft(draftOf(result.policy));
  };
  const prepare = (candidate: Candidate) => action(async () => {
    clearPreview();
    const result = await request<PolicyPreview>(scope, 'POST', candidate, true);
    setPreview({result, candidate, scope});
  });
  const apply = () => action(async () => {
    if (!preview || preview.scope !== scope || !confirmed || !canWrite) return;
    const change = preview;
    clearPreview();
    await request(scope, 'PUT', {...change.candidate, revision:change.result.revision, confirmed:true});
    await load(scope);
    setNotice('New policy version recorded. New admissions use the current restrictive policy.');
  });
  return <main className="page apps-defaults-page">
    <header><h1>Apps defaults &amp; Project overrides</h1><p>Versioned limits constrain existing budget, scheduling and child admission. Safety gates, active holds, account ceilings and permission rules remain authoritative. Blank inherits the current Apps value or existing controls.</p></header>
    <section className="card">
      <label htmlFor="apps-project">Project scope (blank for Apps defaults)</label>{' '}
      <input id="apps-project" value={scope} disabled={busy} maxLength={40} onChange={event => {
        setScope(event.target.value.toUpperCase()); setView(null); clearPreview();
      }} />
      <button type="button" className="primary-button" disabled={busy || !session || (!scope && !session.user.globalRole)}
        onClick={() => void action(() => load(scope))}>Load current settings</button>
      {notice && <p role="status">{notice}</p>}
    </section>
    {view && view.scopeKey === scope && <>
      <section className="card"><h2>{scopeLabel(scope)}: effective overlay</h2>
        <p>Current revision: {view.revision ?? 'Existing controls'}; Apps revision: {view.globalRevision ?? 'Existing controls'}</p>
        <ExistingControls value={view.existing} /><Sources effective={view.effective} />
      </section>
      <section className="card"><h2>Proposed version</h2>
        <p>Budget values are caps in micro-USD (1 USD = 1,000,000). A stricter existing policy still takes precedence. Only authorized administrators may apply a preview.</p>
        <fieldset disabled={!canWrite || busy}>
          {appsPolicyFields.map(key => <p key={key}><label htmlFor={'apps-' + key}>{labels[key]}</label>{' '}
            {key === 'conflictPolicy'
              ? <select id={'apps-' + key} value={draft[key]} onChange={event => { setDraft({...draft, [key]:event.target.value}); clearPreview(); }}>
                  <option value="">Inherit</option><option value="file-module">File and module conflict checks</option>
                  <option value="serialize-project">Also serialize Project Tasks</option>
                </select>
              : <input type="number" min={0} step={1} id={'apps-' + key} value={draft[key]} placeholder="Inherit" onChange={event => {
                  setDraft({...draft, [key]:event.target.value}); clearPreview();
                }} />}
          </p>)}
          <button type="button" className="primary-button" onClick={() => void prepare({policy:draftPolicy(draft)})}>Preview impact</button>{' '}
          <button type="button" className="secondary-button" onClick={() => void prepare({restoreDefaults:true})}>Preview restore to inherited defaults</button>
        </fieldset>
      </section>
      <section className="card"><h2>Version history</h2>
        {!view.history.length && <p>No previous Apps policy versions.</p>}
        {view.history.map(version => <p key={version.revision}>
          Revision {version.revision} · {version.createdAt} · {version.actor}
          {version.restoredFrom ? ' · restored from ' + version.restoredFrom : version.operation === 'restore-defaults' ? ' · restored to defaults' : ''}{' '}
          <button className="secondary-button" type="button" disabled={!canWrite || busy} onClick={() => void prepare({restoreVersion:version.revision})}>Preview restore</button>
        </p>)}
      </section>
      {preview && <section className="card"><h2>Review impact before applying</h2>
        <p>Changes take effect at subsequent admissions, not by cancelling or altering active executions. Current controls are rechecked when applying this exact preview.</p>
        {preview.result.impacts.map(({scopeKey, before, after, existing}) => <div key={scopeKey}>
          <h3>{scopeLabel(scopeKey)}</h3><ExistingControls value={existing} /><ul>{appsPolicyFields.map(key =>
            <li key={key}>{labels[key]}: {human(before[key].value)} ({before[key].source}) → {human(after[key].value)} ({after[key].source})</li>)}</ul>
        </div>)}
        <label><input type="checkbox" checked={confirmed} disabled={busy || !canWrite} onChange={event => setConfirmed(event.target.checked)} /> Confirm this exact configuration change</label>{' '}
        <button type="button" className="primary-button" disabled={!confirmed || busy || !canWrite} onClick={() => void apply()}>Apply confirmed version</button>
      </section>}
    </>}
  </main>;
}
