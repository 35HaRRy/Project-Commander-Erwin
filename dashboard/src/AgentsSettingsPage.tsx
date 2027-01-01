import {readFallbackSettings,saveFallbackSettings,type FallbackSettings,type FallbackCandidateSetting,type FallbackMode} from './agents-api';
import type {DashboardExecutableDecision} from '../../src/dashboard-agents-contract';
import { useVerifiedActor, useVerifiedSession, projectChoices } from './operator-session';
import { readProjectHealth } from './health-api';
import { type Navigate, queryValue, useQueryUpdater, TabPanel, tabProps, onTabKeyDown } from './navigation';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  agentsEffectiveTimingCopy,
  agentsSettingsModeCopy,
  countAffectedPinnedRuns,
  DASHBOARD_AGENT_PROVIDERS,
  DASHBOARD_ASSIGNMENT_ROLES,
  DASHBOARD_ROLE_LABELS,
  formatAccountModelNames,
  parseAgentsViewTab,
  parseGithubPrNumber,
  summarizeAgentsWorkspace,
  validateConnectSubscriptionInput,
  validateRoutingPullRequestInput,
  type DashboardAgentProvider,
  type DashboardAgentsSettingsSnapshot,
  type DashboardAgentsViewTab,
  type DashboardAssignmentChange,
  type DashboardAssignmentRole,
  type DashboardBillingChoice,
  type DashboardEffectiveRoleAssignment,
  type DashboardRoleSelection,
  type DashboardStaleNotice,
  type DashboardSubscriptionAccount,
} from '../../src/dashboard-agents-contract';
import { readConfig } from './api';
import {
  FIXTURE_PREVIEW_ACTOR,
  fixtureAgentsSettings,
  readFixtureSelector,
} from './fixtures';
import {
  AgentsApiError,
  connectSubscriptionAccount,
  createAssignmentChange,
  disconnectSubscriptionAccount,
  listAssignmentChanges,
  listSubscriptionAccounts,projectSubscriptionStatus,changeProjectSubscriptionPriority,type ProjectSubscriptionStatus,type ProjectSubscriptionPriority,
  previewAssignments,
  readDecisionTable,
  readEffectiveAssignments,
  readModelCatalog,
  signInSubscriptionAccount,
  testSubscriptionAccount,
} from './agents-api';
import {
  Badge,
  DataTable,
  formatDisplayTime,
  Icon,
  StateView,
  StatusLabel,
  type DataTableColumn,
} from './components';
import { ReviewConsentCard } from './ReviewConsentCard';

type LoadState<T> =
  | { status: 'loading'; data: null; error: null }
  | { status: 'ready'; data: T; error: null }
  | { status: 'error'; data: null; error: string };

interface RoleDraft {
  override: boolean;
  agent: DashboardAgentProvider;
  model: string;
  accountAlias: string;
}

type RoleDraftMap = Record<DashboardAssignmentRole, RoleDraft>;

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function emptyRoleDrafts(): RoleDraftMap {
  return {
    planner: { override: false, agent: 'claude-code', model: '', accountAlias: '' },
    implementer: { override: false, agent: 'claude-code', model: '', accountAlias: '' },
    reviewer: { override: false, agent: 'claude-code', model: '', accountAlias: '' },
  };
}

function draftsFromEffective(
  assignments: Record<DashboardAssignmentRole, DashboardEffectiveRoleAssignment>,
  scopeType: 'global' | 'project',
): RoleDraftMap {
  return {
    planner: {
      override: scopeType === 'global' || assignments.planner.source === 'project',
      agent: assignments.planner.agent,
      model: assignments.planner.model,
      accountAlias: assignments.planner.accountAlias ?? '',
    },
    implementer: {
      override: scopeType === 'global' || assignments.implementer.source === 'project',
      agent: assignments.implementer.agent,
      model: assignments.implementer.model,
      accountAlias: assignments.implementer.accountAlias ?? '',
    },
    reviewer: {
      override: scopeType === 'global' || assignments.reviewer.source === 'project',
      agent: assignments.reviewer.agent,
      model: assignments.reviewer.model,
      accountAlias: assignments.reviewer.accountAlias ?? '',
    },
  };
}

function buildOverridesPayload(
  drafts: RoleDraftMap,
  scopeType: 'global' | 'project',
): Partial<Record<DashboardAssignmentRole, DashboardRoleSelection | null>> {
  const result: Partial<Record<DashboardAssignmentRole, DashboardRoleSelection | null>> = {};
  for (const role of DASHBOARD_ASSIGNMENT_ROLES) {
    const draft = drafts[role];
    if (scopeType === 'global' || draft.override) {
      result[role] = {
        agent: draft.agent,
        model: draft.model,
        accountAlias: draft.accountAlias,
      };
    } else {
      result[role] = null;
    }
  }
  return result;
}

function activeProjectPolicyFor(
  changes: readonly DashboardAssignmentChange[],
  projectKey: string | undefined,
): { confidential?: boolean; permittedProviders?: readonly string[] } | null {
  if (!projectKey) return null;
  const active = changes.find(
    (change) => change.scopeType === 'project' && change.projectKey === projectKey && change.status === 'active',
  );
  return active?.projectPolicy ?? null;
}

function sourceBadgeTone(source: 'default' | 'global' | 'project'): 'neutral' | 'accent' | 'success' {
  if (source === 'project') return 'success';
  if (source === 'global') return 'accent';
  return 'neutral';
}

function formatChangeAssignments(change: DashboardAssignmentChange): string {
  const entries = Object.entries(change.assignments)
    .filter(([, value]) => Boolean(value))
    .map(([role, value]) => `${DASHBOARD_ROLE_LABELS[role as DashboardAssignmentRole]}: ${value!.agent}/${value!.model}`);
  return entries.length ? entries.join(' · ') : 'Restore all roles to inherited defaults';
}

function effectiveTimingForChange(change: DashboardAssignmentChange): string {
  if (change.status === 'active' && change.activatedAt) {
    return `Active for new Runs since ${formatDisplayTime(change.activatedAt)}`;
  }
  if (change.status === 'pending-approval') {
    return 'Takes effect for new Runs after human PR approval and activation';
  }
  if (change.status === 'superseded' && change.supersededAt) {
    return `Superseded ${formatDisplayTime(change.supersededAt)}`;
  }
  return 'Not active';
}

const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9_]{1,19}$/;

function initialProjectKey(query: URLSearchParams): string {
  const candidate = (query.get('project') || 'PILOT').trim().toUpperCase();
  return PROJECT_KEY_PATTERN.test(candidate) ? candidate : 'PILOT';
}

interface ConnectSubscriptionDrawerProps {
  open: boolean;
  onClose: () => void;
  controlsLocked: boolean;
  connectProvider: DashboardAgentProvider;
  onConnectProviderChange: (provider: DashboardAgentProvider) => void;
  connectAlias: string;
  onConnectAliasChange: (value: string) => void;
  connectConfigHome: string;
  onConnectConfigHomeChange: (value: string) => void;
  connectCommand: string;
  onConnectCommandChange: (value: string) => void;
  connectWorkspace: string;
  onConnectWorkspaceChange: (value: string) => void;
  billingChoice: DashboardBillingChoice;
  onBillingChoiceChange: (choice: DashboardBillingChoice) => void;
  automationConfirmed: boolean;
  onAutomationConfirmedChange: (checked: boolean) => void;
  automationReference: string;
  onAutomationReferenceChange: (value: string) => void;
  paidApiOptIn: boolean;
  onPaidApiOptInChange: (checked: boolean) => void;
  connectError: string | null;
  connectSubmitting: boolean;
  onSubmit: (event: FormEvent) => void;
}

function ConnectSubscriptionDrawer({
  open,
  onClose,
  controlsLocked,
  connectProvider,
  onConnectProviderChange,
  connectAlias,
  onConnectAliasChange,
  connectConfigHome,
  onConnectConfigHomeChange,
  connectCommand,
  onConnectCommandChange,
  connectWorkspace,
  onConnectWorkspaceChange,
  billingChoice,
  onBillingChoiceChange,
  automationConfirmed,
  onAutomationConfirmedChange,
  automationReference,
  onAutomationReferenceChange,
  paidApiOptIn,
  onPaidApiOptInChange,
  connectError,
  connectSubmitting,
  onSubmit,
}: ConnectSubscriptionDrawerProps) {
  const drawerRef = useRef<HTMLDivElement>(null);
  const firstInputRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    firstInputRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !drawerRef.current) return;
      const focusable = [...drawerRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
        (element) => element.offsetParent !== null,
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey) {
        if (document.activeElement === first || !drawerRef.current.contains(document.activeElement)) {
          event.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !drawerRef.current.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      previousFocus?.focus();
    };
  }, [open]);

  if (!open) return null;

  return (
    <div className="agents-drawer-backdrop" onClick={onClose}>
      <div
        ref={drawerRef}
        className="agents-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="connect-drawer-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="agents-drawer-header">
          <div>
            <h2 id="connect-drawer-title">Connect subscription account</h2>
            <p className="muted">Register an authorized ACP provider subscription or paid API endpoint.</p>
          </div>
          <button
            type="button"
            className="secondary-button action-button-sm"
            onClick={onClose}
            aria-label="Close connect subscription drawer"
          >
            <Icon name="cross" />
          </button>
        </header>

        <form
          className="agents-drawer-body decision-form"
          onSubmit={onSubmit}
          aria-label="Connect subscription account"
        >
          {connectError && (
            <p className="form-error" role="alert">
              <Icon name="alert" />
              {connectError}
            </p>
          )}

          <label className="field">
            Provider agent
            <select
              name="connectProvider"
              value={connectProvider}
              onChange={(event) => onConnectProviderChange(event.target.value as DashboardAgentProvider)}
              disabled={controlsLocked || connectSubmitting}
            >
              {DASHBOARD_AGENT_PROVIDERS.map((provider) => (
                <option key={provider} value={provider}>
                  {provider === 'claude-code' ? 'claude-code (Anthropic ACP v1)' : 'codex (OpenAI Codex ACP v1)'}
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            Account alias
            <input
              ref={firstInputRef}
              name="connectAlias"
              value={connectAlias}
              onChange={(event) => onConnectAliasChange(event.target.value)}
              placeholder="claude-team@example.test"
              disabled={controlsLocked || connectSubmitting}
            />
          </label>

          <div className="form-grid">
            <label className="field">
              Isolated configHome (absolute path)
              <input
                name="connectConfigHome"
                value={connectConfigHome}
                onChange={(event) => onConnectConfigHomeChange(event.target.value)}
                placeholder={`/tmp/erwin-${connectProvider}-account`}
                disabled={controlsLocked || connectSubmitting}
              />
            </label>
            <label className="field">
              Adapter command (optional)
              <input
                name="connectCommand"
                value={connectCommand}
                onChange={(event) => onConnectCommandChange(event.target.value)}
                placeholder={connectProvider === 'claude-code' ? 'claude-agent-acp' : 'codex-acp'}
                disabled={controlsLocked || connectSubmitting}
              />
            </label>
          </div>

          <label className="field">
            Workspace sandbox root (optional)
            <input
              name="connectWorkspace"
              value={connectWorkspace}
              onChange={(event) => onConnectWorkspaceChange(event.target.value)}
              placeholder="/tmp"
              disabled={controlsLocked || connectSubmitting}
            />
          </label>

          <div className="agents-billing-group">
            <span className="agents-field-label">Billing authorization</span>
            <div className="agents-billing-grid" role="group" aria-label="Billing authorization">
              <button
                type="button"
                className={`agents-billing-option${billingChoice === 'subscription' ? ' is-selected' : ''}`}
                aria-pressed={billingChoice === 'subscription'}
                disabled={controlsLocked || connectSubmitting}
                onClick={() => onBillingChoiceChange('subscription')}
              >
                <strong>Personal subscription</strong>
                <span>ACP authorized plan</span>
              </button>
              <button
                type="button"
                className={`agents-billing-option${billingChoice === 'paid-api' ? ' is-selected' : ''}`}
                aria-pressed={billingChoice === 'paid-api'}
                disabled={controlsLocked || connectSubmitting}
                onClick={() => onBillingChoiceChange('paid-api')}
              >
                <strong>Paid API billing</strong>
                <span>Explicit environment opt-in</span>
              </button>
            </div>
          </div>

          {billingChoice === 'subscription' ? (
            <div className="inset agents-consent-box">
              <label className="checkbox-field">
                <input
                  type="checkbox"
                  checked={automationConfirmed}
                  onChange={(event) => onAutomationConfirmedChange(event.target.checked)}
                  disabled={controlsLocked || connectSubmitting}
                />
                Confirm provider subscription automation terms
              </label>
              <label className="field">
                Automation terms reference
                <input
                  name="automationReference"
                  value={automationReference}
                  onChange={(event) => onAutomationReferenceChange(event.target.value)}
                  placeholder="Reviewed provider subscription automation terms"
                  disabled={controlsLocked || connectSubmitting}
                />
              </label>
            </div>
          ) : (
            <div className="inset agents-consent-box is-warning">
              <label className="checkbox-field">
                <input
                  type="checkbox"
                  checked={paidApiOptIn}
                  onChange={(event) => onPaidApiOptInChange(event.target.checked)}
                  disabled={controlsLocked || connectSubmitting}
                />
                Explicitly opt in to paid API billing (credentials come only from allowlisted process environment)
              </label>
            </div>
          )}

          <div className="agents-timing-callout">
            <strong>When changes take effect:</strong> {agentsEffectiveTimingCopy.disconnect}
          </div>

          <footer className="agents-drawer-footer">
            <button
              type="button"
              className="secondary-button"
              onClick={onClose}
              disabled={connectSubmitting}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="primary-button"
              disabled={controlsLocked || connectSubmitting}
            >
              {connectSubmitting ? 'Connecting…' : 'Connect subscription'}
            </button>
          </footer>
        </form>
      </div>
    </div>
  );
}

interface DisconnectAccountDialogProps {
  account: DashboardSubscriptionAccount | null;
  loadingCount: boolean;
  loadError: string | null;
  submitting: boolean;
  controlsLocked: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

function DisconnectAccountDialog({
  account,
  loadingCount,
  loadError,
  submitting,
  controlsLocked,
  onConfirm,
  onCancel,
}: DisconnectAccountDialogProps) {
  const dialogRef = useRef<HTMLElement | null>(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const submittingRef = useRef(submitting);
  submittingRef.current = submitting;

  useEffect(() => {
    if (!account) return;
    const dialog = dialogRef.current;
    if (!dialog) return;

    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const getFocusable = () => [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
      (element) => element.offsetParent !== null || element === document.activeElement,
    );
    (getFocusable()[0] ?? dialog).focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (!submittingRef.current) {
          event.preventDefault();
          onCancelRef.current();
        }
        return;
      }
      if (event.key !== 'Tab') return;
      const focusables = getFocusable();
      if (focusables.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !dialog.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !dialog.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (previousFocus && previousFocus.isConnected) previousFocus.focus();
    };
  }, [account]);

  if (!account) return null;

  const affectedRunCount = countAffectedPinnedRuns(account.runReferences);
  const affectedRunLabel = `${affectedRunCount} affected pinned Run${affectedRunCount === 1 ? '' : 's'}`;

  return (
    <div
      className="dialog-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget && !submitting) onCancel();
      }}
    >
      <section
        ref={dialogRef}
        className="card decision-panel approval-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="disconnect-account-title"
        tabIndex={-1}
      >
        <div className="split dialog-header">
          <h2 id="disconnect-account-title">
            <Icon name="alert" />
            Disconnect <span className="mono">{account.accountAlias}</span>?
          </h2>
          <button
            type="button"
            className="secondary-button dialog-close"
            onClick={onCancel}
            disabled={submitting}
            aria-label="Close disconnect confirmation dialog"
          >
            <Icon name="cross" />
            Close
          </button>
        </div>

        {loadingCount ? (
          <p role="status">Checking current affected pinned Runs…</p>
        ) : loadError ? (
          <p className="form-error" role="alert">
            <Icon name="alert" />
            {loadError}
          </p>
        ) : (
          <>
            <p>
              Currently referenced by <strong className="mono">{affectedRunLabel}</strong>.
            </p>
            <p className="muted">{agentsEffectiveTimingCopy.disconnect}</p>
          </>
        )}

        <div className="card-actions">
          <button
            type="button"
            className="secondary-button"
            onClick={onCancel}
            disabled={submitting}
          >
            Cancel
          </button>
          <button
            type="button"
            className="primary-button reject"
            onClick={onConfirm}
            disabled={controlsLocked || loadingCount || Boolean(loadError) || submitting}
          >
            {submitting ? 'Disconnecting…' : 'Confirm disconnect'}
          </button>
        </div>
      </section>
    </div>
  );
}

function ProviderFallbackSettings({choices,disabled}:{choices:DashboardExecutableDecision[];disabled:boolean}){
  const [settings,setSettings]=useState<FallbackSettings|null>(null);
  const [error,setError]=useState<string|null>(null);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState<string|null>(null);
  const load=useCallback(()=>{setError(null);void readFallbackSettings().then(setSettings).catch(e=>setError(e instanceof Error?e.message:'Unable to load fallback settings'));},[]);
  useEffect(load,[load]);
  const candidateKey=(candidate:FallbackCandidateSetting)=>JSON.stringify([candidate.role,candidate.adapter,candidate.model,candidate.accountAlias]);
  const candidateChoices=choices.filter((c):c is DashboardExecutableDecision & {role:'planner'|'implementer'}=>c.role==='planner'||c.role==='implementer').map(c=>({role:c.role,adapter:c.agent,model:c.model,accountAlias:c.accountAlias}));
  return <section className="agents-subview" aria-label="Provider fallback settings">
    <h2>Provider fallback</h2>
    <p>Applies only before the affected step's first prompt or side effect, on verified account quota holds. Existing decisions, budgets, manual holds and reviewer independence remain binding. Paid API/model refusals never trigger a fallback.</p>
    {error&&<p role="alert" className="form-error">{error} <button type="button" onClick={load}>Reload settings</button></p>}
    {settings&&<>
      <label>Fallback mode <select aria-label="Fallback mode" disabled={disabled||busy} value={settings.mode} onChange={e=>setSettings({...settings,mode:e.target.value as FallbackMode})}>
        <option value="new-run">A — New approved Run (retain immutable assignment)</option>
        <option value="controlled">B — Controlled same-Run fallback (default)</option>
        <option value="automatic">C — Automatic, explicitly approved subscription alternatives</option>
      </select></label>
      <p>Approved alternatives (top listed eligible choice first; no selection means wait for the original account). Only verified subscription assignments can be saved.</p>
      {settings.candidates.map((candidate,index)=><div key={candidateKey(candidate)} className="inline-actions"><span>{index+1}. {candidate.role}: {candidate.adapter}/{candidate.model} ({candidate.accountAlias})</span><button type="button" disabled={disabled||busy} onClick={()=>setSettings({...settings,candidates:settings.candidates.filter((_,i)=>i!==index)})}>Remove</button></div>)}
      <label>Add alternative <select aria-label="Add fallback alternative" value="" disabled={disabled||busy||settings.candidates.length>=12} onChange={e=>{const candidate=candidateChoices.find(c=>candidateKey(c)===e.target.value);if(candidate)setSettings({...settings,candidates:[...settings.candidates,candidate]});}}>
        <option value="">Select connected eligible account/model</option>{candidateChoices.filter(c=>!settings.candidates.some(item=>candidateKey(item)===candidateKey(c))).map(c=><option key={candidateKey(c)} value={candidateKey(c)}>{c.role}: {c.adapter}/{c.model} ({c.accountAlias})</option>)}
      </select></label>
      <div className="inline-actions"><button className="primary-button" type="button" disabled={disabled||busy} onClick={()=>{setBusy(true);setError(null);setNotice(null);void saveFallbackSettings(settings).then(saved=>{setSettings(saved);setNotice(`Saved version ${saved.revision}. Pending fallback approvals under earlier settings are invalidated.`);}).catch(e=>setError(e instanceof Error?e.message:'Could not save settings')).finally(()=>setBusy(false));}}>Save fallback settings</button><button type="button" disabled={busy} onClick={load}>Reload</button></div>
      {notice&&<p role="status">{notice}</p>}
    </>}
  </section>;
}

export function AgentsSettingsPage({ query, navigate, defaultProjectKey }: { query: URLSearchParams; navigate: Navigate; defaultProjectKey?: string }) {
  const session = useVerifiedSession();
  const verifiedActor = useVerifiedActor();
  const [serverProjects, setServerProjects] = useState<string[] | null>(null);
  const scopedProjects = session ? projectChoices(session, serverProjects ?? []) : null;
  const fixture = readFixtureSelector(query);
  const queryView = query.get('view');
  const requestedProject = query.get('project')?.trim() ? initialProjectKey(query) : (defaultProjectKey || initialProjectKey(query));
  const resolvedInitialProject = scopedProjects ? (scopedProjects.includes(requestedProject) ? requestedProject : scopedProjects[0] ?? '') : requestedProject;
  const updateUrl = useQueryUpdater('/dashboard/settings/agents', navigate);
  const activeTab = parseAgentsViewTab(queryView);
  const setActiveTab = (value: DashboardAgentsViewTab) => updateUrl('view', value === 'subscriptions' ? null : value);
  const [connectDrawerOpen, setConnectDrawerOpen] = useState(false);

  const [reloadIndex, setReloadIndex] = useState(0);
  const [requestedScope, setScopeType] = queryValue<'global' | 'project'>(query, 'scope', 'project', updateUrl, ['global', 'project']);
  const scopeType = session?.user.globalRole && serverProjects?.length === 0 ? 'global' : requestedScope;
  const [projectKey, setProjectKey] = useState(() => resolvedInitialProject);
  const activeProjectKey = resolvedInitialProject;
  const setActiveProjectKey = (key: string) => updateUrl('project', key);
  const [projectKeyError, setProjectKeyError] = useState<string | null>(null);
  const loadedScopeRef = useRef<string | null>(null);
  const [state, setState] = useState<LoadState<DashboardAgentsSettingsSnapshot>>({
    status: 'loading',
    data: null,
    error: null,
  });

  const [configError, setConfigError] = useState(false);
  const [configRetry, setConfigRetry] = useState(0);
  const [enteredActor, setActor] = useState(() => (fixture ? FIXTURE_PREVIEW_ACTOR : ''));
  const actor = verifiedActor ?? enteredActor;
  const [staleNotice, setStaleNotice] = useState<DashboardStaleNotice | null>(null);

  // Connect subscription drawer form state
  const [connectProvider, setConnectProvider] = useState<DashboardAgentProvider>('claude-code');
  const [connectAlias, setConnectAlias] = useState('');
  const [connectConfigHome, setConnectConfigHome] = useState('');
  const [connectCommand, setConnectCommand] = useState('');
  const [connectWorkspace, setConnectWorkspace] = useState('/tmp');
  const [billingChoice, setBillingChoice] = useState<DashboardBillingChoice>('subscription');
  const [automationConfirmed, setAutomationConfirmed] = useState(false);
  const [automationReference, setAutomationReference] = useState('');
  const [paidApiOptIn, setPaidApiOptIn] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [connectSubmitting, setConnectSubmitting] = useState(false);
  const [projectAccounts,setProjectAccounts]=useState<ProjectSubscriptionStatus[]>([]);
  const [projectAccountError,setProjectAccountError]=useState(false);
  const [projectPriority,setProjectPriority]=useState<ProjectSubscriptionPriority>({accountIds:[],revision:null});
  const [orderedAccounts,setOrderedAccounts]=useState('');
  const [priorityMessage,setPriorityMessage]=useState('');
  useEffect(()=>{let active=true;setProjectAccounts([]);setProjectAccountError(false);if(session&&activeProjectKey)void projectSubscriptionStatus(activeProjectKey).then(value=>{if(active){setProjectAccounts(value.accounts);setProjectPriority(value.priority);setOrderedAccounts(value.priority.accountIds.join(', '));}},()=>{if(active)setProjectAccountError(true);});return()=>{active=false;};},[session,activeProjectKey,reloadIndex]);
  const [accountNotice, setAccountNotice] = useState<{ tone: 'accepted' | 'invalid'; text: string } | null>(null);
  const [busyAccountId, setBusyAccountId] = useState<string | null>(null);
  const [disconnectDialog, setDisconnectDialog] = useState<{
    account: DashboardSubscriptionAccount;
    loadingCount: boolean;
    loadError: string | null;
  } | null>(null);
  const disconnectRequestSeqRef = useRef(0);

  // Assignment preview & override state
  const [drafts, setDrafts] = useState<RoleDraftMap>(() => emptyRoleDrafts());
  const [confidential, setConfidential] = useState(false);
  const [permittedAnthropic, setPermittedAnthropic] = useState(true);
  const [permittedOpenai, setPermittedOpenai] = useState(true);
  const [policyTouched, setPolicyTouched] = useState(false);
  const [loadedProjectPolicy, setLoadedProjectPolicy] = useState<{ confidential?: boolean; permittedProviders?: readonly string[] } | null>(null);
  const [fallbackImplementerProvider, setFallbackImplementerProvider] = useState('');
  const [previewStatus, setPreviewStatus] = useState<'current' | 'dirty'>('current');
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const draftRevisionRef = useRef(0);
  const previewRequestSeqRef = useRef(0);

  // Routing PR submission state
  const [prUrl, setPrUrl] = useState('');
  const [prTitle, setPrTitle] = useState('');
  const [changeSummary, setChangeSummary] = useState('');
  const [changeError, setChangeError] = useState<string | null>(null);
  const [changeSubmitting, setChangeSubmitting] = useState(false);
  const [createdChange, setCreatedChange] = useState<DashboardAssignmentChange | null>(null);

  useEffect(() => {
    if (!session?.user.globalRole || serverProjects !== null) return;
    let cancelled = false;
    readProjectHealth().then(data => {
      if (cancelled) return;
      const options = projectChoices(session, data.projects);
      setServerProjects(options);
    }).catch(error => {
      if (!cancelled) setState({ status: 'error', data: null, error: error instanceof Error ? error.message : 'Unable to load authorized Projects.' });
    });
    return () => { cancelled = true; };
  }, [session, requestedProject, reloadIndex, serverProjects]);

  useEffect(() => {
    setProjectKey(activeProjectKey);
    setProjectKeyError(null);
  }, [activeProjectKey]);

  useEffect(() => {
    if (fixture || verifiedActor) return;
    let cancelled = false;
    setConfigError(false);
    readConfig()
      .then((config) => {
        if (!cancelled && config.supervisor) setActor((current) => current || config.supervisor || '');
      })
      .catch(() => { if (!cancelled) setConfigError(true); });
    return () => { cancelled = true; };
  }, [fixture, verifiedActor, configRetry]);

  useEffect(() => {
    let cancelled = false;
    if (fixture === 'loading') {
      setState({ status: 'loading', data: null, error: null });
      setStaleNotice(null);
      return () => { cancelled = true; };
    }
    if (fixture === 'error') {
      setState({ status: 'error', data: null, error: agentsSettingsModeCopy.error.body });
      setStaleNotice(null);
      return () => { cancelled = true; };
    }
    if (fixture === 'settings' || fixture === 'empty' || fixture === 'stale') {
      const snapshot = fixtureAgentsSettings(fixture);
      draftRevisionRef.current += 1;
      previewRequestSeqRef.current += 1;
      setState({ status: 'ready', data: snapshot, error: null });
      setStaleNotice(snapshot.staleNotice);
      setDrafts(draftsFromEffective(snapshot.effective.assignments, scopeType));
      setPreviewStatus('current');
      setPreviewBusy(false);
      return () => { cancelled = true; };
    }

    if (session?.user.globalRole && serverProjects === null) return;
    if (session && !session.user.globalRole && !activeProjectKey) {
      setState({ status: 'error', data: null, error: 'No authorized Projects are assigned to this session.' });
      return;
    }
    const requestScope = `${scopeType}:${activeProjectKey}`;
    if (loadedScopeRef.current !== requestScope) {
      // A different scope discards the previous snapshot immediately. Back
      // navigation must not mistake that discarded snapshot for retained data.
      loadedScopeRef.current = null;
      setStaleNotice(null);
      setState({ status: 'loading', data: null, error: null });
    }
    const effectiveKey = scopeType === 'project' ? activeProjectKey.trim().toUpperCase() : undefined;
    Promise.all([
      listSubscriptionAccounts(true).catch((error: unknown) => {
        if (error instanceof AgentsApiError && error.status === 403) return [];
        throw error;
      }),
      readDecisionTable(effectiveKey||undefined),
      readModelCatalog(),
      readEffectiveAssignments(effectiveKey || undefined),
      listAssignmentChanges(),
    ])
      .then(([accounts, decisionTable, models, effective, changes]) => {
        if (cancelled) return;
        const snapshot: DashboardAgentsSettingsSnapshot = {
          generatedAt: new Date().toISOString(),
          accounts,
          decisionTable,
          models,
          effective,
          changes,
          staleNotice: null,
        };
        loadedScopeRef.current = requestScope;
        setState({ status: 'ready', data: snapshot, error: null });
        setStaleNotice(null);
        draftRevisionRef.current += 1;
        previewRequestSeqRef.current += 1;
        setDrafts(draftsFromEffective(effective.assignments, scopeType));
        setPreviewStatus('current');
        setPreviewBusy(false);
        const storedPolicy = activeProjectPolicyFor(changes, effectiveKey);
        setLoadedProjectPolicy(storedPolicy);
        setConfidential(Boolean(storedPolicy?.confidential));
        const allowed = storedPolicy?.permittedProviders?.map((provider) => provider.toLowerCase()) ?? [];
        setPermittedAnthropic(allowed.length === 0 || allowed.includes('anthropic'));
        setPermittedOpenai(allowed.length === 0 || allowed.includes('openai'));
        setPolicyTouched(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message = error instanceof Error ? error.message : agentsSettingsModeCopy.error.body;
        if (loadedScopeRef.current === requestScope && !(error instanceof AgentsApiError && [401, 403].includes(error.status))) {
          setStaleNotice({ title: 'Refresh failed', body: 'Showing the last successful snapshot. Reload before making changes.', detail: message });
        } else {
          loadedScopeRef.current = null;
          setState({ status: 'error', data: null, error: message });
        }
      });

    return () => { cancelled = true; };
  }, [fixture, reloadIndex, scopeType, activeProjectKey, session, serverProjects]);

  const reloadAll = useCallback(() => {
    setAccountNotice(null);
    setPreviewError(null);
    setChangeError(null);
    setReloadIndex((value) => value + 1);
  }, []);

  const handleCloseConnectDrawer = useCallback(() => {
    setConnectDrawerOpen(false);
    setAutomationConfirmed(false);
    setAutomationReference('');
    setPaidApiOptIn(false);
    setConnectError(null);
  }, []);

  const handleLoadProject = () => {
    const normalized = projectKey.trim().toUpperCase();
    if (scopedProjects && !scopedProjects.includes(normalized)) {
      setProjectKeyError('Select an authorized Project.');
      return;
    }
    if (!PROJECT_KEY_PATTERN.test(normalized)) {
      setProjectKeyError('Project key must be 2–20 uppercase letters, digits, or underscores starting with a letter (e.g. PILOT).');
      return;
    }
    setProjectKeyError(null);
    setScopeType('project');
    setActiveProjectKey(normalized);
  };

  const noPermittedProviders = scopeType === 'project' && !permittedAnthropic && !permittedOpenai;
  const projectKeyUnloaded = scopeType === 'project' && projectKey.trim().toUpperCase() !== activeProjectKey.trim().toUpperCase();

  const currentProjectPolicy = useCallback(() => {
    if (!policyTouched && loadedProjectPolicy) {
      return {
        ...(loadedProjectPolicy.confidential !== undefined ? { confidential: loadedProjectPolicy.confidential } : {}),
        ...(loadedProjectPolicy.permittedProviders ? { permittedProviders: [...loadedProjectPolicy.permittedProviders] } : {}),
      };
    }
    const providers: string[] = [];
    if (permittedAnthropic) providers.push('anthropic');
    if (permittedOpenai) providers.push('openai');
    return {
      confidential,
      permittedProviders: providers,
    };
  }, [policyTouched, loadedProjectPolicy, confidential, permittedAnthropic, permittedOpenai]);

  const markDraftDirty = useCallback(() => {
    draftRevisionRef.current += 1;
    previewRequestSeqRef.current += 1;
    setPreviewStatus('dirty');
    setPreviewBusy(false);
    setPreviewError(null);
    setChangeError(null);
  }, []);

  const runPreview = useCallback(async (nextDrafts: RoleDraftMap) => {
    if (fixture || state.status !== 'ready') return;
    if (projectKeyUnloaded) {
      setPreviewError(`Load project ${projectKey.trim().toUpperCase() || '(empty)'} before previewing overrides.`);
      return;
    }
    if (noPermittedProviders) {
      setPreviewError('Select at least one permitted provider for this project.');
      return;
    }
    const targetRevision = draftRevisionRef.current;
    const requestId = ++previewRequestSeqRef.current;
    setPreviewBusy(true);
    setPreviewError(null);
    try {
      const normalizedProject = activeProjectKey.trim().toUpperCase();
      const projectPolicy = scopeType === 'project' ? currentProjectPolicy() : undefined;
      const result = await previewAssignments({
        scopeType,
        ...(scopeType === 'project' && normalizedProject ? { projectKey: normalizedProject } : {}),
        ...(projectPolicy ? { project: projectPolicy } : {}),
        overrides: buildOverridesPayload(nextDrafts, scopeType),
        ...(scopeType === 'project' && fallbackImplementerProvider ? { implementerActualProvider: fallbackImplementerProvider } : {}),
      });
      if (requestId !== previewRequestSeqRef.current || targetRevision !== draftRevisionRef.current) return;
      setState((current) => (current.status === 'ready' ? { ...current, data: { ...current.data, effective: result } } : current));
      setPreviewStatus('current');
      if (scopeType === 'project') {
        setDrafts((current) => {
          const synced: RoleDraftMap = { ...current };
          for (const role of DASHBOARD_ASSIGNMENT_ROLES) {
            if (!nextDrafts[role].override) {
              const effectiveRole = result.assignments[role];
              synced[role] = {
                override: false,
                agent: effectiveRole.agent,
                model: effectiveRole.model,
                accountAlias: effectiveRole.accountAlias ?? '',
              };
            }
          }
          return synced;
        });
      }
    } catch (error) {
      if (requestId !== previewRequestSeqRef.current || targetRevision !== draftRevisionRef.current) return;
      if (error instanceof AgentsApiError && error.status === 409) {
        setStaleNotice({
          title: agentsSettingsModeCopy.stale.title,
          body: agentsSettingsModeCopy.stale.body,
          detail: error.message,
        });
      } else {
        setPreviewError(error instanceof Error ? error.message : 'Preview request failed.');
      }
    } finally {
      if (requestId === previewRequestSeqRef.current && targetRevision === draftRevisionRef.current) {
        setPreviewBusy(false);
      }
    }
  }, [fixture, state.status, activeProjectKey, scopeType, currentProjectPolicy, fallbackImplementerProvider, projectKey, projectKeyUnloaded, noPermittedProviders]);

  const handleConnectSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (fixture || staleNotice) return;
    const validationError = validateConnectSubscriptionInput({
      actor,
      provider: connectProvider,
      accountAlias: connectAlias,
      configHome: connectConfigHome,
      billingChoice,
      automationConfirmed,
      automationReference,
      paidApiOptIn,
    });
    if (validationError) {
      setConnectError(validationError);
      return;
    }
    setConnectError(null);
    setAccountNotice(null);
    setConnectSubmitting(true);
    try {
      const nowIso = new Date().toISOString();
      const account = await connectSubscriptionAccount({
        provider: connectProvider,
        accountAlias: connectAlias.trim(),
        actor: actor.trim(),
        ...(connectCommand.trim() ? { command: connectCommand.trim() } : {}),
        ...(connectWorkspace.trim() ? { workspace: connectWorkspace.trim() } : {}),
        configHome: connectConfigHome.trim(),
        billing: billingChoice === 'subscription'
          ? {
              choice: 'subscription',
              subscriptionAutomation: {
                confirmed: true,
                confirmedAt: nowIso,
                reference: automationReference.trim(),
              },
            }
          : {
              choice: 'paid-api',
              paidApiOptIn: true,
              paidApiOptInAt: nowIso,
            },
      });
      setConnectAlias('');
      setConnectConfigHome('');
      setAutomationConfirmed(false);
      setAutomationReference('');
      setPaidApiOptIn(false);
      setConnectDrawerOpen(false);
      setAccountNotice({
        tone: account.connectionState === 'available' ? 'accepted' : 'invalid',
        text: `Connected ${account.accountAlias} (${account.provider}): state is ${account.connectionState}.`,
      });
      setReloadIndex((value) => value + 1);
    } catch (error) {
      setConnectError(error instanceof Error ? error.message : 'Unable to connect subscription account.');
    } finally {
      setConnectSubmitting(false);
    }
  };

  const handleTestAccount = async (account: DashboardSubscriptionAccount) => {
    if (fixture || staleNotice) return;
    setBusyAccountId(account.accountId);
    setAccountNotice(null);
    try {
      const updated = await testSubscriptionAccount(account.accountId);
      setAccountNotice({
        tone: updated.connectionState === 'available' ? 'accepted' : 'invalid',
        text: `Tested ${updated.accountAlias}: ${updated.connectionState} (validated ${updated.validation.validatedAt ? formatDisplayTime(updated.validation.validatedAt) : 'just now'}).`,
      });
      setReloadIndex((value) => value + 1);
    } catch (error) {
      if (error instanceof AgentsApiError && error.status === 409) {
        setStaleNotice({
          title: agentsSettingsModeCopy.stale.title,
          body: agentsSettingsModeCopy.stale.body,
          detail: error.message,
        });
      } else {
        setAccountNotice({
          tone: 'invalid',
          text: error instanceof Error ? error.message : 'Testing account failed.',
        });
      }
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleSignInAccount = async (account: DashboardSubscriptionAccount) => {
    if (fixture || staleNotice) return;
    if (!actor.trim()) {
      setAccountNotice({ tone: 'invalid', text: 'Operator actor is required before provider sign-in.' });
      return;
    }
    setBusyAccountId(account.accountId);
    setAccountNotice(null);
    try {
      const result = await signInSubscriptionAccount(account.accountId, { actor: actor.trim() });
      setAccountNotice({
        tone: result.account.connectionState === 'available' ? 'accepted' : 'invalid',
        text: `Provider sign-in completed for ${result.account.accountAlias}: state is ${result.account.connectionState}.`,
      });
      setReloadIndex((value) => value + 1);
    } catch (error) {
      setAccountNotice({
        tone: 'invalid',
        text: error instanceof Error ? error.message : 'Provider sign-in failed.',
      });
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleRequestDisconnect = async (account: DashboardSubscriptionAccount) => {
    if (fixture || staleNotice) return;
    if (!actor.trim()) {
      setAccountNotice({ tone: 'invalid', text: 'Operator actor is required to disconnect an account.' });
      return;
    }
    const requestSeq = ++disconnectRequestSeqRef.current;
    setAccountNotice(null);
    setDisconnectDialog({ account, loadingCount: true, loadError: null });
    try {
      const accounts = await listSubscriptionAccounts(true);
      if (requestSeq !== disconnectRequestSeqRef.current) return;
      setState((current) => (current.status === 'ready'
        ? { ...current, data: { ...current.data, accounts } }
        : current));
      const fresh = accounts.find((item) => item.accountId === account.accountId);
      if (!fresh || fresh.connectionState === 'disconnected') {
        setDisconnectDialog(null);
        setStaleNotice({
          title: agentsSettingsModeCopy.stale.title,
          body: agentsSettingsModeCopy.stale.body,
          detail: `${account.accountAlias} was already disconnected or removed in another session.`,
        });
        return;
      }
      setDisconnectDialog({ account: fresh, loadingCount: false, loadError: null });
    } catch (error) {
      if (requestSeq !== disconnectRequestSeqRef.current) return;
      setDisconnectDialog({
        account,
        loadingCount: false,
        loadError: error instanceof Error ? error.message : 'Unable to load current affected pinned Run count.',
      });
    }
  };

  const handleCancelDisconnect = useCallback(() => {
    disconnectRequestSeqRef.current += 1;
    setDisconnectDialog(null);
  }, []);

  const handleDisconnectAccount = async (account: DashboardSubscriptionAccount) => {
    if (fixture || staleNotice) return;
    if (!actor.trim()) {
      setAccountNotice({ tone: 'invalid', text: 'Operator actor is required to disconnect an account.' });
      return;
    }
    setBusyAccountId(account.accountId);
    setAccountNotice(null);
    try {
      const updated = await disconnectSubscriptionAccount(account.accountId, {
        actor: actor.trim(),
        reason: 'Disconnected from dashboard Agents & Subscriptions settings',
      });
      disconnectRequestSeqRef.current += 1;
      setDisconnectDialog(null);
      setAccountNotice({
        tone: 'accepted',
        text: `Disconnected ${updated.accountAlias}. Access was removed immediately.`,
      });
      setReloadIndex((value) => value + 1);
    } catch (error) {
      disconnectRequestSeqRef.current += 1;
      setDisconnectDialog(null);
      if (error instanceof AgentsApiError && error.status === 409) {
        setStaleNotice({
          title: agentsSettingsModeCopy.stale.title,
          body: agentsSettingsModeCopy.stale.body,
          detail: error.message,
        });
      } else {
        setAccountNotice({
          tone: 'invalid',
          text: error instanceof Error ? error.message : 'Disconnecting account failed.',
        });
      }
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleConfirmDisconnect = () => {
    if (!disconnectDialog || disconnectDialog.loadingCount || disconnectDialog.loadError) return;
    void handleDisconnectAccount(disconnectDialog.account);
  };

  const handleRestoreRoleInheritance = (role: DashboardAssignmentRole) => {
    const nextDrafts: RoleDraftMap = {
      ...drafts,
      [role]: { ...drafts[role], override: false },
    };
    setDrafts(nextDrafts);
    markDraftDirty();
    void runPreview(nextDrafts);
  };

  const handleRestoreAllInheritance = () => {
    const nextDrafts: RoleDraftMap = {
      planner: { ...drafts.planner, override: false },
      implementer: { ...drafts.implementer, override: false },
      reviewer: { ...drafts.reviewer, override: false },
    };
    setDrafts(nextDrafts);
    markDraftDirty();
    void runPreview(nextDrafts);
  };

  const handleSubmitRoutingChange = async (event: FormEvent) => {
    event.preventDefault();
    if (fixture || staleNotice || state.status !== 'ready') return;
    const normalizedProject = activeProjectKey.trim().toUpperCase();
    const validationError = validateRoutingPullRequestInput({
      actor,
      scopeType,
      projectKey: normalizedProject,
      pullRequestUrl: prUrl,
    });
    if (validationError) {
      setChangeError(validationError);
      return;
    }
    if (projectKeyUnloaded) {
      setChangeError(`Load project ${projectKey.trim().toUpperCase() || '(empty)'} before submitting a routing change.`);
      return;
    }
    if (noPermittedProviders) {
      setChangeError('Select at least one permitted provider for this project.');
      return;
    }
    if (previewStatus !== 'current' || state.data.effective.validation.status !== 'valid') {
      setChangeError('Preview the updated role assignments and pass validation before submitting.');
      return;
    }
    const prNumber = parseGithubPrNumber(prUrl);
    if (prNumber === null) {
      setChangeError('Provide a valid GitHub pull request URL.');
      return;
    }
    setChangeError(null);
    setChangeSubmitting(true);
    try {
      const projectPolicy = scopeType === 'project' ? currentProjectPolicy() : undefined;
      const created = await createAssignmentChange({
        actor: actor.trim(),
        scopeType,
        ...(scopeType === 'project' ? { projectKey: normalizedProject, ...(projectPolicy ? { project: projectPolicy } : {}) } : {}),
        assignments: buildOverridesPayload(drafts, scopeType),
        pullRequest: {
          url: prUrl.trim(),
          number: prNumber,
          ...(prTitle.trim() ? { title: prTitle.trim() } : {}),
        },
        ...(changeSummary.trim() ? { summary: changeSummary.trim() } : {}),
      });
      setCreatedChange(created);
      setPrUrl('');
      setPrTitle('');
      setChangeSummary('');
      setReloadIndex((value) => value + 1);
    } catch (error) {
      if (error instanceof AgentsApiError && error.validation) {
        setState((current) => (current.status === 'ready'
          ? { ...current, data: { ...current.data, effective: { ...current.data.effective, validation: error.validation! } } }
          : current));
        setChangeError(error.message);
      } else if (error instanceof AgentsApiError && error.status === 409) {
        setStaleNotice({
          title: agentsSettingsModeCopy.stale.title,
          body: agentsSettingsModeCopy.stale.body,
          detail: error.message,
        });
      } else {
        setChangeError(error instanceof Error ? error.message : 'Unable to submit routing PR change.');
      }
    } finally {
      setChangeSubmitting(false);
    }
  };

  if (state.status === 'loading' || (!fixture && state.status === 'ready' && loadedScopeRef.current !== `${scopeType}:${activeProjectKey}`)) {
    return (
      <main className="page settings-page agents-page">
        <header className="page-heading">
          <h1>Agents &amp; Subscriptions</h1>
          <p>Provider connections, role policies, and human-approved routing PRs.</p>
        </header>
        <StateView kind="loading" title={agentsSettingsModeCopy.loading.title} body={agentsSettingsModeCopy.loading.body} />
      </main>
    );
  }

  if (state.status === 'error') {
    return (
      <main className="page settings-page agents-page">
        <header className="page-heading">
          <h1>Agents &amp; Subscriptions</h1>
          <p>Provider connections, role policies, and human-approved routing PRs.</p>
        </header>
        <StateView
          kind="error"
          title={agentsSettingsModeCopy.error.title}
          body={state.error}
          action={<button type="button" className="primary-button" onClick={reloadAll}><Icon name="retry" />Retry</button>}
        />
      </main>
    );
  }

  const snapshot = state.data;
  const summary = summarizeAgentsWorkspace(snapshot);
  const controlsLocked = Boolean(staleNotice);
  const validation = snapshot.effective.validation;
  const hasProjectOverride = summary.overrideCount > 0;

  const accountColumns: readonly DataTableColumn<DashboardSubscriptionAccount>[] = [
    {
      key: 'alias',
      header: 'Account & provider',
      render: (account) => {
        const acpVersion = account.capabilities.acp?.protocolVersion;
        return (
          <div className="cell-stack">
            <strong className="mono">{account.accountAlias}</strong>
            <div className="badge-row">
              <Badge tone="accent">{account.provider}</Badge>
              <span className="muted mono">ACP {acpVersion ? `v${acpVersion}` : 'unverified'}</span>
            </div>
          </div>
        );
      },
    },
    {
      key: 'billing',
      header: 'Billing & auth',
      render: (account) => {
        const authStatus = account.capabilities.authentication?.status ?? 'unknown';
        return (
          <div className="cell-stack">
            <span>{account.billing.choice.replace('-', ' ')}</span>
            <small className={authStatus === 'verified' ? 'agents-tone-success mono' : 'muted mono'}>{authStatus}</small>
          </div>
        );
      },
    },
    {
      key: 'state',
      header: 'State',
      render: (account) => (
        <div className="cell-stack">
          <StatusLabel status={account.connectionState} />
          {account.connectionState === 'disconnected' && account.disconnectActor && (
            <small className="muted">
              By {account.disconnectActor}{account.disconnectReason ? ` · ${account.disconnectReason}` : ''}
            </small>
          )}
        </div>
      ),
    },
    {
      key: 'models',
      header: 'ACP models',
      mono: true,
      render: (account) => formatAccountModelNames(account),
    },
    {
      key: 'quota',
      header: 'Quota & pins',
      render: (account) => {
        const quotaDetail = account.capabilities.quotaVisibility?.detail ?? 'ACP v1 quota not exposed';
        const pinnedCount = countAffectedPinnedRuns(account.runReferences);
        return (
          <div className="cell-stack">
            <small>{quotaDetail}</small>
            <small className="muted">{pinnedCount} pinned Run{pinnedCount === 1 ? '' : 's'}</small>
          </div>
        );
      },
    },
    {
      key: 'validated',
      header: 'Validated',
      mono: true,
      render: (account) => (account.validation.validatedAt ? formatDisplayTime(account.validation.validatedAt) : 'Not validated'),
    },
    {
      key: 'actions',
      header: 'Actions',
      align: 'right',
      render: (account) => {
        const busy = busyAccountId === account.accountId;
        const disconnected = account.connectionState === 'disconnected';
        const needsSignIn = !disconnected && account.capabilities.authentication?.status !== 'verified';
        return (
          <div className="inline-actions">
            <button
              type="button"
              className="secondary-button action-button-sm"
              disabled={controlsLocked || disconnected || busy}
              onClick={() => void handleTestAccount(account)}
              aria-label={`Test ${account.accountAlias}`}
            >
              Test
            </button>
            {needsSignIn && (
              <button
                type="button"
                className="secondary-button action-button-sm"
                disabled={controlsLocked || busy}
                onClick={() => void handleSignInAccount(account)}
                aria-label={`Sign in ${account.accountAlias}`}
              >
                Sign in
              </button>
            )}
            <button
              type="button"
              className="secondary-button action-button-sm agents-danger-button"
              disabled={controlsLocked || disconnected || busy}
              onClick={() => void handleRequestDisconnect(account)}
              aria-label={`Disconnect ${account.accountAlias}`}
            >
              Disconnect
            </button>
          </div>
        );
      },
    },
  ];

  const changeColumns: readonly DataTableColumn<DashboardAssignmentChange>[] = [
    {
      key: 'scope',
      header: 'Scope & status',
      render: (change) => (
        <div className="cell-stack">
          <strong className="mono">{change.scopeType === 'project' ? `project: ${change.projectKey}` : 'global'}</strong>
          <div className="badge-row">
            <StatusLabel status={change.status} />
            {change.status === 'active' && change.approval?.approvedBy && (
              <small className="muted">by {change.approval.approvedBy}</small>
            )}
          </div>
        </div>
      ),
    },
    {
      key: 'assignments',
      header: 'Role changes',
      mono: true,
      render: (change) => formatChangeAssignments(change),
    },
    {
      key: 'pr',
      header: 'Pull request',
      render: (change) => (
        <div className="cell-stack">
          <a href={change.pullRequest.url} target="_blank" rel="noreferrer">
            PR #{change.pullRequest.number}
            <Icon name="external" />
          </a>
          {change.pullRequest.title && <small className="muted">{change.pullRequest.title}</small>}
        </div>
      ),
    },
    {
      key: 'timing',
      header: 'Takes effect',
      render: (change) => <span>{effectiveTimingForChange(change)}</span>,
    },
    {
      key: 'created',
      header: 'Created',
      align: 'right',
      mono: true,
      render: (change) => formatDisplayTime(change.createdAt),
    },
  ];

  const evaluatedModelNames = (agent: DashboardAgentProvider) => {
    const names = new Set<string>();
    for (const model of snapshot.models) {
      if (model.agents.includes(agent) || !model.evaluated) names.add(model.model);
    }
    for (const option of snapshot.decisionTable.catalog) {
      if (option.agent === agent) names.add(option.model);
    }
    return [...names];
  };

  const accountsForAgent = (agent: DashboardAgentProvider) => {
    const aliases = new Set<string>();
    for (const account of snapshot.accounts) {
      if (account.provider === agent && account.connectionState === 'available') {
        aliases.add(account.accountAlias);
      }
    }
    for (const decision of snapshot.decisionTable.assignments) {
      if (decision.agent === agent) aliases.add(decision.accountAlias);
    }
    return [...aliases];
  };

  const tabs: readonly { id: DashboardAgentsViewTab; label: string; count: number; highlight?: boolean }[] = [
    { id: 'subscriptions', label: 'Subscription accounts', count: summary.availableCount },
    { id: 'roles', label: 'Role assignments', count: summary.overrideCount, highlight: summary.overrideCount > 0 },
    { id: 'history', label: 'Routing PR history', count: summary.totalPrCount, highlight: summary.pendingPrCount > 0 },
  ];

  return (
    <main className="page settings-page agents-page">
      <header className="agents-header">
        <div className="page-heading">
          <h1>
            Agents &amp; Subscriptions
            <span className="count">{summary.availableCount} connected</span>
          </h1>
          <p>Provider connections, role policies, and human-approved routing PRs.</p>
        </div>

        <div className="agents-header-controls">
          <div className="agents-project-box">
            <label htmlFor="agents-project-input" className="mono muted">Project:</label>
            {scopedProjects ? <select id="agents-project-input" aria-label="Project scope Jira key" value={scopedProjects.includes(projectKey) ? projectKey : ''} disabled={controlsLocked} onChange={event => { setProjectKey(event.target.value); setProjectKeyError(null); }}>
              <option value="" disabled>Select authorized Project</option>
              {scopedProjects.map(key => <option key={key} value={key}>{key}</option>)}
            </select> : <input
              id="agents-project-input"
              name="projectKey"
              value={projectKey}
              onChange={(event) => {
                setProjectKey(event.target.value.toUpperCase());
                setProjectKeyError(null);
              }}
              placeholder="PILOT"
              aria-label="Project scope Jira key"
              disabled={controlsLocked}
            />}
            <button
              type="button"
              className="secondary-button action-button-sm"
              disabled={controlsLocked || !projectKey.trim() || Boolean(scopedProjects && !scopedProjects.includes(projectKey))}
              onClick={handleLoadProject}
            >
              Load
            </button>
          </div>

          <button
            type="button"
            className="secondary-button action-button-sm"
            onClick={reloadAll}
            aria-label="Refresh agents and subscriptions"
          >
            <Icon name="retry" />
            Refresh
          </button>
        </div>
      </header>

      {configError && <p className="notice notice-error" role="alert">Configuration unavailable. <button type="button" className="secondary-button" onClick={() => setConfigRetry(value => value + 1)}>Retry configuration</button></p>}
      {projectKeyError && (
        <p className="form-error" role="alert">
          <Icon name="alert" />
          {projectKeyError}
        </p>
      )}
      {!projectKeyError && projectKeyUnloaded && (
        <p className="form-error" role="status">
          <Icon name="alert" />
          Click Load to switch from {activeProjectKey} before previewing or submitting.
        </p>
      )}

      <div className="agents-view-bar">
        <div className="agents-tablist" role="tablist" onKeyDown={onTabKeyDown} aria-label="Agents and subscriptions views">
          {tabs.map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                {...tabProps('agents-view', tab.id, isActive)}
                className={`agents-tab${isActive ? ' is-active' : ''}`}
                onClick={() => setActiveTab(tab.id)}
              >
                <span>{tab.label}</span>
                {tab.count > 0 && (
                  <span className={`agents-tab-count mono${tab.highlight ? ' is-highlight' : ''}`}>
                    {tab.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <label className="agents-actor-control">
          <span className="muted">{verifiedActor ? "Verified operator" : "Operator actor"}</span>
          <input
            name="operatorActor"
            readOnly={verifiedActor !== null}
            value={actor}
            onChange={(event) => setActor(event.target.value)}
            placeholder="operator@example.test"
            disabled={controlsLocked}
          />
        </label>
      </div>

      {staleNotice && (
        <div className="outcome stale" role="status">
          <Icon name="alert" />
          <div>
            <strong>{staleNotice.title}</strong>
            <p>{staleNotice.body}</p>
            <p>{staleNotice.detail}</p>
            <div className="inline-actions" style={{ marginTop: '0.5rem' }}>
              <button type="button" className="secondary-button action-button-sm" onClick={reloadAll}>
                Load current state
              </button>
            </div>
          </div>
        </div>
      )}

      {snapshot.decisionTable.setupRequired && (
        <div className="outcome" role="status">
          <Icon name="alert" />
          <div>
            <strong>Subscription setup required before starting Runs</strong>
            <p>
              Missing executable default accounts for:{' '}
              {snapshot.decisionTable.setup.missingDefaults
                .map((missing) => `${DASHBOARD_ROLE_LABELS[missing.role]} (${missing.agent}/${missing.model})`)
                .join(', ')}.
            </p>
          </div>
        </div>
      )}

      <section className="agents-timing-strip" aria-label="When changes take effect">
        <div className="agents-timing-cell">
          <div className="agents-timing-title">
            <Icon name="clock" />
            <strong>When changes take effect · Disconnect</strong>
          </div>
          <p>{agentsEffectiveTimingCopy.disconnect}</p>
        </div>
        <div className="agents-timing-cell">
          <div className="agents-timing-title">
            <Icon name="pull" />
            <strong>When changes take effect · Routing PR</strong>
          </div>
          <p>{agentsEffectiveTimingCopy.routingChange}</p>
        </div>
      </section>

      {!fixture && (session?.user.globalRole==='admin'||session?.user.globalRole==='owner') && <ProviderFallbackSettings choices={snapshot.decisionTable.assignments} disabled={controlsLocked} />}
      <TabPanel group="agents-view" tab={activeTab}>
      {activeTab === 'subscriptions' && session && (
        <section className="agents-subview" aria-label="Project subscription status"><h2>Project subscription status</h2><p>Personal account lifecycle and grants are managed in <a href="/dashboard/settings/profile">User Profile</a>. Project administrators see only granted account status.</p>{projectAccountError?<p>Project account status is unavailable or not authorized.</p>:projectAccounts.length===0?<p>No currently granted Project accounts.</p>:<ul>{projectAccounts.map(account=><li key={account.accountId}>{account.provider} · {account.connectionState} · {account.validationStatus} · {account.accountId}</li>)}</ul>}{!projectAccountError&&projectAccounts.length>0&&<form onSubmit={e=>{e.preventDefault();setPriorityMessage('');void changeProjectSubscriptionPriority(activeProjectKey,orderedAccounts.split(',').map(id=>id.trim()).filter(Boolean),projectPriority.revision).then(value=>{setProjectPriority(value);setPriorityMessage('Project account order saved.');},error=>setPriorityMessage(error instanceof Error?error.message:'Unable to save account order'));}}><label>Authorized account IDs in preferred order (comma separated)<input value={orderedAccounts} onChange={e=>setOrderedAccounts(e.target.value)} disabled={controlsLocked}/></label><button className="secondary-button" disabled={controlsLocked}>Save account order</button><p role="status">{priorityMessage}</p></form>}</section>
      )}
      {activeTab === 'subscriptions' && !session && (
        <section className="agents-subview" aria-label="Subscription accounts">
          <div className="agents-subview-header">
            <div>
              <h2>Subscription accounts</h2>
              <p>Manage authorized ACP provider subscriptions, billing compliance, and isolated adapter configurations.</p>
            </div>
            <div className="inline-actions">
              <Badge tone={summary.availableCount > 0 ? 'success' : 'warning'}>
                {summary.availableCount} available / {summary.totalCount} total
              </Badge>
              <button
                type="button"
                className="primary-button"
                disabled={controlsLocked}
                onClick={() => {
                  setConnectError(null);
                  setConnectDrawerOpen(true);
                }}
              >
                + Connect subscription
              </button>
            </div>
          </div>

          {accountNotice && (
            <div className={`outcome ${accountNotice.tone}`} role="status">
              <Icon name={accountNotice.tone === 'accepted' ? 'check' : 'alert'} />
              <div><strong>{accountNotice.text}</strong></div>
            </div>
          )}

          {snapshot.accounts.length === 0 ? (
            <section className="card agents-empty-card" aria-live="polite">
              <span className="state-icon"><Icon name="alert" /></span>
              <h3>{agentsSettingsModeCopy.empty.title}</h3>
              <p>{agentsSettingsModeCopy.empty.body}</p>
              <button
                type="button"
                className="primary-button"
                disabled={controlsLocked}
                onClick={() => {
                  setConnectError(null);
                  setConnectDrawerOpen(true);
                }}
              >
                Connect first subscription
              </button>
            </section>
          ) : (
            <DataTable
              ariaLabel="Connected subscription accounts"
              caption="Connected subscription accounts"
              columns={accountColumns}
              rows={snapshot.accounts}
              rowKey={(account) => account.accountId}
              emptyTitle={agentsSettingsModeCopy.empty.title}
              emptyBody={agentsSettingsModeCopy.empty.body}
            />
          )}
        </section>
      )}

      {activeTab === 'roles' && (
        <section className="agents-subview" aria-label="Role assignments">
          <div className="agents-subview-header">
            <div>
              <h2>
                Effective role assignments ({scopeType === 'project' ? activeProjectKey : 'Global defaults'})
              </h2>
              <p>Configure Planner, Implementer, and Reviewer bindings. Changes require a human-approved routing PR.</p>
            </div>
            <div className="inline-actions">
              <label className="agents-scope-select">
                <span className="muted">Scope</span>
                <select
                  name="assignmentScope"
                  value={scopeType}
                  onChange={(event) => {
                    const nextScope = event.target.value as 'global' | 'project';
                    setScopeType(nextScope);
                    markDraftDirty();
                    if (state.status === 'ready') {
                      setDrafts(draftsFromEffective(state.data.effective.assignments, nextScope));
                    }
                  }}
                  disabled={controlsLocked}
                >
                  <option value="project">Project override</option>
                  <option value="global" disabled={Boolean(session && !session.user.globalRole)}>Global defaults</option>
                </select>
              </label>
              {scopeType === 'project' && hasProjectOverride && (
                <button
                  type="button"
                  className="secondary-button"
                  disabled={controlsLocked || previewBusy}
                  onClick={handleRestoreAllInheritance}
                >
                  Restore all inherited
                </button>
              )}
            </div>
          </div>

          {scopeType === 'project' && !fixture && (
            <ReviewConsentCard projectKey={activeProjectKey} reloadIndex={reloadIndex} disabled={controlsLocked} />
          )}

          {previewStatus === 'dirty' ? (
            <div className="outcome" role="status">
              <Icon name="alert" />
              <div>
                <strong>Preview required before submitting</strong>
                <p>Role assignments or project policy changed. Run Preview override to validate the updated draft before submitting a routing PR.</p>
              </div>
            </div>
          ) : validation.status === 'valid' ? (
            <div className="outcome accepted" role="status">
              <Icon name="check" />
              <div>
                <strong>Assignment validation passed</strong>
                <p>Every role is executable from the decision table and Reviewer uses an independent provider from Implementer.</p>
              </div>
            </div>
          ) : (
            <div className="outcome invalid" role="alert">
              <Icon name="alert" />
              <div>
                <strong>Assignment validation rejected</strong>
                <ul className="validation-list">
                  {validation.issues.map((issue, index) => (
                    <li key={`${issue.code}-${issue.role ?? 'all'}-${index}`}>
                      <span className="mono">{issue.code}</span>
                      {issue.role ? ` (${DASHBOARD_ROLE_LABELS[issue.role]})` : ''}: {issue.detail}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          <div className="role-editor-grid">
            {DASHBOARD_ASSIGNMENT_ROLES.map((role) => {
              const draft = drafts[role];
              const effective = snapshot.effective.assignments[role];
              const isOverridden = effective.source === 'project';
              const modelChoices = evaluatedModelNames(draft.agent);
              const accountChoices = accountsForAgent(draft.agent);
              const roleDisabled = controlsLocked || (scopeType === 'project' && !draft.override);

              return (
                <article
                  className={`role-editor-card agents-role-card${isOverridden ? ' is-overridden' : ''}`}
                  key={role}
                  data-role-editor={role}
                >
                  <div className="split">
                    <div className="badge-row">
                      <strong className="mono">{DASHBOARD_ROLE_LABELS[role]}</strong>
                      <Badge tone={sourceBadgeTone(effective.source)}>
                        {effective.source}
                        {effective.sourceVersionId ? ` (${effective.sourceVersionId.slice(0, 8)})` : ''}
                      </Badge>
                    </div>
                    {scopeType === 'project' && (
                      <label className="checkbox-field">
                        <input
                          type="checkbox"
                          name={`override-${role}`}
                          checked={draft.override}
                          onChange={(event) => {
                            const checked = event.target.checked;
                            setDrafts((current) => ({
                              ...current,
                              [role]: { ...current[role], override: checked },
                            }));
                            markDraftDirty();
                          }}
                          disabled={controlsLocked}
                        />
                        Override
                      </label>
                    )}
                  </div>

                  <label className="field">
                    Agent
                    <select
                      name={`agent-${role}`}
                      value={draft.agent}
                      onChange={(event) => {
                        const nextAgent = event.target.value as DashboardAgentProvider;
                        const nextModels = evaluatedModelNames(nextAgent);
                        const nextAccounts = accountsForAgent(nextAgent);
                        setDrafts((current) => ({
                          ...current,
                          [role]: {
                            ...current[role],
                            agent: nextAgent,
                            model: nextModels[0] ?? current[role].model,
                            accountAlias: nextAccounts[0] ?? '',
                          },
                        }));
                        markDraftDirty();
                      }}
                      disabled={roleDisabled}
                    >
                      {DASHBOARD_AGENT_PROVIDERS.map((provider) => (
                        <option key={provider} value={provider}>{provider}</option>
                      ))}
                    </select>
                  </label>

                  <label className="field">
                    Model
                    <select
                      name={`model-${role}`}
                      value={draft.model}
                      onChange={(event) => {
                        const nextModel = event.target.value;
                        setDrafts((current) => ({
                          ...current,
                          [role]: { ...current[role], model: nextModel },
                        }));
                        markDraftDirty();
                      }}
                      disabled={roleDisabled}
                    >
                      {!modelChoices.includes(draft.model) && <option value={draft.model}>{draft.model}</option>}
                      {modelChoices.map((modelName) => {
                        const entry = snapshot.models.find((item) => item.model === modelName);
                        return (
                          <option key={modelName} value={modelName}>
                            {modelName}{entry && !entry.evaluated ? ' (unevaluated)' : ''}
                          </option>
                        );
                      })}
                    </select>
                  </label>

                  <label className="field">
                    Account alias
                    <select
                      name={`account-${role}`}
                      value={draft.accountAlias}
                      onChange={(event) => {
                        const nextAlias = event.target.value;
                        setDrafts((current) => ({
                          ...current,
                          [role]: { ...current[role], accountAlias: nextAlias },
                        }));
                        markDraftDirty();
                      }}
                      disabled={roleDisabled}
                    >
                      {!accountChoices.includes(draft.accountAlias) && (
                        <option value={draft.accountAlias}>{draft.accountAlias || 'Select connected account'}</option>
                      )}
                      {accountChoices.map((alias) => (
                        <option key={alias} value={alias}>{alias}</option>
                      ))}
                    </select>
                  </label>

                  <footer className="agents-role-card-footer">
                    <span className="mono muted">Provider: {effective.modelProvider}</span>
                    {isOverridden && scopeType === 'project' ? (
                      <button
                        type="button"
                        className="secondary-button action-button-sm"
                        disabled={controlsLocked || previewBusy}
                        onClick={() => handleRestoreRoleInheritance(role)}
                        aria-label={`Restore inheritance for ${DASHBOARD_ROLE_LABELS[role]}`}
                      >
                        Restore inheritance
                      </button>
                    ) : (
                      <span className="muted">Inherited default</span>
                    )}
                  </footer>
                </article>
              );
            })}
          </div>

          {previewError && (
            <p className="form-error" role="alert">
              <Icon name="alert" />
              {previewError}
            </p>
          )}

          <div className="card-actions">
            <button
              type="button"
              className="primary-button"
              disabled={controlsLocked || previewBusy || projectKeyUnloaded || noPermittedProviders}
              onClick={() => void runPreview(drafts)}
            >
              {previewBusy ? 'Previewing…' : 'Preview override'}
            </button>
          </div>

          {scopeType === 'project' && (
            <section className="card agents-policy-card">
              <h3>Project policy restrictions ({activeProjectKey})</h3>
              <div className="checkbox-row">
                <label className="checkbox-field">
                  <input
                    type="checkbox"
                    checked={confidential}
                    onChange={(event) => {
                      setConfidential(event.target.checked);
                      setPolicyTouched(true);
                      markDraftDirty();
                    }}
                    disabled={controlsLocked}
                  />
                  Confidential project (blocks free models)
                </label>
                <label className="checkbox-field">
                  <input
                    type="checkbox"
                    checked={permittedAnthropic}
                    onChange={(event) => {
                      setPermittedAnthropic(event.target.checked);
                      setPolicyTouched(true);
                      markDraftDirty();
                    }}
                    disabled={controlsLocked}
                  />
                  Permit anthropic
                </label>
                <label className="checkbox-field">
                  <input
                    type="checkbox"
                    checked={permittedOpenai}
                    onChange={(event) => {
                      setPermittedOpenai(event.target.checked);
                      setPolicyTouched(true);
                      markDraftDirty();
                    }}
                    disabled={controlsLocked}
                  />
                  Permit openai
                </label>
              </div>
              {noPermittedProviders && (
                <p className="form-error" role="alert">
                  <Icon name="alert" />
                  Select at least one permitted provider for this project.
                </p>
              )}
              <label className="field">
                Fallback Implementer provider check (optional independence validation)
                <select
                  name="fallbackImplementerProvider"
                  value={fallbackImplementerProvider}
                  onChange={(event) => {
                    setFallbackImplementerProvider(event.target.value);
                    markDraftDirty();
                  }}
                  disabled={controlsLocked}
                >
                  <option value="">Use effective Implementer provider</option>
                  <option value="anthropic">anthropic</option>
                  <option value="openai">openai</option>
                </select>
              </label>
            </section>
          )}

          <section className="card">
            <header className="card-heading">
              <h2><Icon name="pull" />Submit routing PR for role changes</h2>
              <StatusLabel
                status={previewStatus === 'dirty' ? 'preview required' : validation.status}
                tone={previewStatus === 'dirty' ? 'warning' : undefined}
              />
            </header>

            <form
              className="decision-form"
              onSubmit={(event) => void handleSubmitRoutingChange(event)}
              aria-label="Submit routing PR change"
            >
              <div className="form-grid">
                <label className="field">
                  GitHub pull request URL
                  <input
                    name="pullRequestUrl"
                    value={prUrl}
                    onChange={(event) => setPrUrl(event.target.value)}
                    placeholder="https://github.com/35HaRRy/Project-Commander-Erwin/pull/123"
                    disabled={controlsLocked || changeSubmitting}
                  />
                </label>
                <label className="field">
                  Pull request title (optional)
                  <input
                    name="pullRequestTitle"
                    value={prTitle}
                    onChange={(event) => setPrTitle(event.target.value)}
                    placeholder={`Update ${activeProjectKey} Implementer routing`}
                    disabled={controlsLocked || changeSubmitting}
                  />
                </label>
                <label className="field full-width">
                  Change summary (optional)
                  <input
                    name="changeSummary"
                    value={changeSummary}
                    onChange={(event) => setChangeSummary(event.target.value)}
                    placeholder="Reason for updating role assignments"
                    disabled={controlsLocked || changeSubmitting}
                  />
                </label>
              </div>

              <div className="agents-timing-callout">
                <strong>When changes take effect:</strong> {agentsEffectiveTimingCopy.routingChange}
              </div>

              {changeError && (
                <p className="form-error" role="alert">
                  <Icon name="alert" />
                  {changeError}
                </p>
              )}

              {createdChange && (
                <div className="outcome accepted" role="status">
                  <Icon name="check" />
                  <div>
                    <strong>Routing change recorded as pending PR approval</strong>
                    <p>
                      Version <span className="mono">{createdChange.versionId.slice(0, 8)}</span>
                      {createdChange.approvalMarker ? <> · Marker <span className="mono">{createdChange.approvalMarker}</span></> : null}
                      {createdChange.approvalArtifact ? <> · Commit <span className="mono">{createdChange.approvalArtifact.path}</span></> : null}.
                      {' '}Takes effect for newly started Runs after human PR approval and activation.
                    </p>
                    {createdChange.approvalArtifact?.content && (
                      <pre className="plan-text" aria-label="Routing PR approval artifact JSON">
                        {createdChange.approvalArtifact.content}
                      </pre>
                    )}
                    <p>
                      <a href={createdChange.pullRequest.url} target="_blank" rel="noreferrer">
                        Follow routing PR #{createdChange.pullRequest.number}
                        <Icon name="external" />
                      </a>
                    </p>
                  </div>
                </div>
              )}

              <div className="card-actions">
                <button
                  type="submit"
                  className="primary-button"
                  disabled={controlsLocked || changeSubmitting || previewStatus !== 'current' || validation.status !== 'valid' || projectKeyUnloaded || noPermittedProviders}
                >
                  {changeSubmitting ? 'Submitting…' : 'Submit routing PR change'}
                </button>
              </div>
            </form>
          </section>
        </section>
      )}

      {activeTab === 'history' && (
        <section className="agents-subview" aria-label="Routing PR history">
          <div className="agents-subview-header">
            <div>
              <h2>Routing PR history</h2>
              <p>Audit trail of role assignment change requests, approval markers, and activation timings.</p>
            </div>
            <Badge tone={summary.pendingPrCount > 0 ? 'warning' : 'neutral'}>
              {summary.pendingPrCount} pending / {summary.totalPrCount} total
            </Badge>
          </div>

          <DataTable
            ariaLabel="Routing PR changes"
            caption="Routing PR changes"
            columns={changeColumns}
            rows={snapshot.changes}
            rowKey={(change) => change.versionId}
            emptyTitle="No routing PR changes recorded"
            emptyBody="Preview an assignment change in Role assignments and submit it with a GitHub pull request to start human approval."
          />
        </section>
      )}

      </TabPanel>
      <ConnectSubscriptionDrawer
        open={connectDrawerOpen}
        onClose={handleCloseConnectDrawer}
        controlsLocked={controlsLocked}
        connectProvider={connectProvider}
        onConnectProviderChange={setConnectProvider}
        connectAlias={connectAlias}
        onConnectAliasChange={setConnectAlias}
        connectConfigHome={connectConfigHome}
        onConnectConfigHomeChange={setConnectConfigHome}
        connectCommand={connectCommand}
        onConnectCommandChange={setConnectCommand}
        connectWorkspace={connectWorkspace}
        onConnectWorkspaceChange={setConnectWorkspace}
        billingChoice={billingChoice}
        onBillingChoiceChange={setBillingChoice}
        automationConfirmed={automationConfirmed}
        onAutomationConfirmedChange={setAutomationConfirmed}
        automationReference={automationReference}
        onAutomationReferenceChange={setAutomationReference}
        paidApiOptIn={paidApiOptIn}
        onPaidApiOptInChange={setPaidApiOptIn}
        connectError={connectError}
        connectSubmitting={connectSubmitting}
        onSubmit={(event) => void handleConnectSubmit(event)}
      />

      <DisconnectAccountDialog
        account={disconnectDialog?.account ?? null}
        loadingCount={disconnectDialog?.loadingCount ?? false}
        loadError={disconnectDialog?.loadError ?? null}
        submitting={disconnectDialog ? busyAccountId === disconnectDialog.account.accountId : false}
        controlsLocked={controlsLocked}
        onConfirm={handleConfirmDisconnect}
        onCancel={handleCancelDisconnect}
      />
    </main>
  );
}
