import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  agentsEffectiveTimingCopy,
  agentsSettingsModeCopy,
  DASHBOARD_AGENT_PROVIDERS,
  DASHBOARD_ASSIGNMENT_ROLES,
  DASHBOARD_ROLE_LABELS,
  fixtureAgentsSettings,
  parseGithubPrNumber,
  validateConnectSubscriptionInput,
  validateRoutingPullRequestInput,
  type DashboardAgentProvider,
  type DashboardAgentsSettingsSnapshot,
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
  AgentsApiError,
  connectSubscriptionAccount,
  createAssignmentChange,
  disconnectSubscriptionAccount,
  listAssignmentChanges,
  listSubscriptionAccounts,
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
  EvidenceCard,
  formatDisplayTime,
  Icon,
  StateView,
  StatusLabel,
  type DataTableColumn,
} from './components';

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

export function AgentsSettingsPage({ query }: { query: URLSearchParams }) {
  const fixture = query.get('fixture');
  const [reloadIndex, setReloadIndex] = useState(0);
  const [scopeType, setScopeType] = useState<'global' | 'project'>('project');
  const [projectKey, setProjectKey] = useState(() => initialProjectKey(query));
  const [activeProjectKey, setActiveProjectKey] = useState(() => initialProjectKey(query));
  const [projectKeyError, setProjectKeyError] = useState<string | null>(null);
  const [state, setState] = useState<LoadState<DashboardAgentsSettingsSnapshot>>({
    status: 'loading',
    data: null,
    error: null,
  });

  const [actor, setActor] = useState(() => (fixture ? 'supervisor@example.test' : ''));
  const [staleNotice, setStaleNotice] = useState<DashboardStaleNotice | null>(null);

  // Connect subscription form state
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
  const [accountNotice, setAccountNotice] = useState<{ tone: 'accepted' | 'invalid'; text: string } | null>(null);
  const [busyAccountId, setBusyAccountId] = useState<string | null>(null);

  // Assignment preview & override state
  const [drafts, setDrafts] = useState<RoleDraftMap>(() =>
    draftsFromEffective(fixtureAgentsSettings('settings').effective.assignments, 'project'),
  );
  const [confidential, setConfidential] = useState(false);
  const [permittedAnthropic, setPermittedAnthropic] = useState(true);
  const [permittedOpenai, setPermittedOpenai] = useState(true);
  const [policyTouched, setPolicyTouched] = useState(false);
  const [loadedProjectPolicy, setLoadedProjectPolicy] = useState<{ confidential?: boolean; permittedProviders?: readonly string[] } | null>(null);
  const [fallbackImplementerProvider, setFallbackImplementerProvider] = useState('');
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  // Routing PR submission state
  const [prUrl, setPrUrl] = useState('');
  const [prTitle, setPrTitle] = useState('');
  const [changeSummary, setChangeSummary] = useState('');
  const [changeError, setChangeError] = useState<string | null>(null);
  const [changeSubmitting, setChangeSubmitting] = useState(false);
  const [createdChange, setCreatedChange] = useState<DashboardAssignmentChange | null>(null);

  useEffect(() => {
    if (fixture) return;
    let cancelled = false;
    readConfig()
      .then((config) => {
        if (!cancelled && config.supervisor) setActor((current) => current || config.supervisor || '');
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [fixture]);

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
      setState({ status: 'ready', data: snapshot, error: null });
      setStaleNotice(snapshot.staleNotice);
      setDrafts(draftsFromEffective(snapshot.effective.assignments, scopeType));
      return () => { cancelled = true; };
    }

    if (reloadIndex === 0) {
      setState({ status: 'loading', data: null, error: null });
    }
    const effectiveKey = scopeType === 'project' ? activeProjectKey.trim().toUpperCase() : undefined;
    Promise.all([
      listSubscriptionAccounts(true),
      readDecisionTable(),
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
        setState({ status: 'ready', data: snapshot, error: null });
        setStaleNotice(null);
        setDrafts(draftsFromEffective(effective.assignments, scopeType));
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
        setState({
          status: 'error',
          data: null,
          error: error instanceof Error ? error.message : agentsSettingsModeCopy.error.body,
        });
      });

    return () => { cancelled = true; };
  }, [fixture, reloadIndex, scopeType, activeProjectKey]);

  const reloadAll = useCallback(() => {
    setStaleNotice(null);
    setAccountNotice(null);
    setPreviewError(null);
    setChangeError(null);
    setReloadIndex((value) => value + 1);
  }, []);

  const noPermittedProviders = scopeType === 'project' && !permittedAnthropic && !permittedOpenai;
  const projectKeyUnloaded = scopeType === 'project' && projectKey.trim().toUpperCase() !== activeProjectKey.trim().toUpperCase();

  const currentProjectPolicy = useCallback(() => {
    if (!policyTouched) {
      if (!loadedProjectPolicy) return undefined;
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
    setPreviewBusy(true);
    setPreviewError(null);
    try {
      const normalizedProject = activeProjectKey.trim().toUpperCase();
      const projectPolicy = scopeType === 'project' ? currentProjectPolicy() : undefined;
      const result = await previewAssignments({
        ...(scopeType === 'project' && normalizedProject ? { projectKey: normalizedProject } : {}),
        ...(projectPolicy ? { project: projectPolicy } : {}),
        overrides: buildOverridesPayload(nextDrafts, scopeType),
        ...(fallbackImplementerProvider ? { implementerActualProvider: fallbackImplementerProvider } : {}),
      });
      setState((current) => (current.status === 'ready' ? { ...current, data: { ...current.data, effective: result } } : current));
    } catch (error) {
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
      setPreviewBusy(false);
    }
  }, [fixture, state.status, activeProjectKey, scopeType, currentProjectPolicy, fallbackImplementerProvider]);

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
      setAccountNotice({
        tone: account.connectionState === 'available' ? 'accepted' : 'invalid',
        text: `Connected ${account.accountAlias} (${account.provider}): state is ${account.connectionState}.`,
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
        setConnectError(error instanceof Error ? error.message : 'Unable to connect subscription account.');
      }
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
      if (error instanceof AgentsApiError && error.status === 409) {
        setStaleNotice({
          title: agentsSettingsModeCopy.stale.title,
          body: agentsSettingsModeCopy.stale.body,
          detail: error.message,
        });
      } else {
        setAccountNotice({
          tone: 'invalid',
          text: error instanceof Error ? error.message : 'Provider sign-in failed.',
        });
      }
    } finally {
      setBusyAccountId(null);
    }
  };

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
      setAccountNotice({
        tone: 'accepted',
        text: `Disconnected ${updated.accountAlias}. Access was removed immediately.`,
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
          text: error instanceof Error ? error.message : 'Disconnecting account failed.',
        });
      }
    } finally {
      setBusyAccountId(null);
    }
  };

  const handleRestoreRoleInheritance = (role: DashboardAssignmentRole) => {
    const nextDrafts: RoleDraftMap = {
      ...drafts,
      [role]: { ...drafts[role], override: false },
    };
    setDrafts(nextDrafts);
    void runPreview(nextDrafts);
  };

  const handleRestoreAllInheritance = () => {
    const nextDrafts: RoleDraftMap = {
      planner: { ...drafts.planner, override: false },
      implementer: { ...drafts.implementer, override: false },
      reviewer: { ...drafts.reviewer, override: false },
    };
    setDrafts(nextDrafts);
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

  if (state.status === 'loading') {
    return (
      <main className="page settings-page">
        <header className="page-heading">
          <h1>Agents &amp; Subscriptions</h1>
          <p>Manage provider connections, role assignments, and routing PR approvals.</p>
        </header>
        <StateView kind="loading" title={agentsSettingsModeCopy.loading.title} body={agentsSettingsModeCopy.loading.body} />
      </main>
    );
  }

  if (state.status === 'error') {
    return (
      <main className="page settings-page">
        <header className="page-heading">
          <h1>Agents &amp; Subscriptions</h1>
          <p>Manage provider connections, role assignments, and routing PR approvals.</p>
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
  const connectedCount = snapshot.accounts.filter((account) => account.connectionState === 'available').length;
  const controlsLocked = Boolean(staleNotice);
  const validation = snapshot.effective.validation;
  const hasProjectOverride = DASHBOARD_ASSIGNMENT_ROLES.some(
    (role) => snapshot.effective.assignments[role].source === 'project',
  );

  const accountColumns: readonly DataTableColumn<DashboardSubscriptionAccount>[] = [
    {
      key: 'alias',
      header: 'Account',
      render: (account) => (
        <div className="cell-stack">
          <strong className="mono">{account.accountAlias}</strong>
          <div className="badge-row">
            <Badge tone="accent">{account.provider}</Badge>
            <Badge>{account.billing.choice}</Badge>
          </div>
        </div>
      ),
    },
    {
      key: 'state',
      header: 'State',
      render: (account) => <StatusLabel status={account.connectionState} />,
    },
    {
      key: 'capabilities',
      header: 'Capabilities & quota',
      render: (account) => {
        const authStatus = account.capabilities.authentication?.status ?? 'unknown';
        const acpVersion = account.capabilities.acp?.protocolVersion;
        const modelCount = account.capabilities.acp?.availableModels?.length ?? 0;
        const quotaDetail = account.capabilities.quotaVisibility?.detail ?? 'ACP v1 quota not exposed';
        return (
          <div className="cell-stack">
            <span>Auth: <strong>{authStatus}</strong> · ACP {acpVersion ? `v${acpVersion}` : 'unverified'} · {modelCount} models</span>
            <small>{quotaDetail}</small>
          </div>
        );
      },
    },
    {
      key: 'validated',
      header: 'Validated & pins',
      render: (account) => (
        <div className="cell-stack">
          <span>{account.validation.validatedAt ? formatDisplayTime(account.validation.validatedAt) : 'Not validated'}</span>
          <small>{account.runReferences.length} pinned Run{account.runReferences.length === 1 ? '' : 's'}</small>
        </div>
      ),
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
              className="secondary-button action-button-sm"
              disabled={controlsLocked || disconnected || busy}
              onClick={() => void handleDisconnectAccount(account)}
              aria-label={`Disconnect ${account.accountAlias}`}
            >
              Disconnect
            </button>
          </div>
        );
      },
    },
  ];

  const effectiveRows = DASHBOARD_ASSIGNMENT_ROLES.map((role) => snapshot.effective.assignments[role]);
  const effectiveColumns: readonly DataTableColumn<DashboardEffectiveRoleAssignment>[] = [
    {
      key: 'role',
      header: 'Role',
      render: (row) => <strong>{DASHBOARD_ROLE_LABELS[row.role]}</strong>,
    },
    {
      key: 'agent',
      header: 'Agent',
      mono: true,
      render: (row) => row.agent,
    },
    {
      key: 'model',
      header: 'Model',
      mono: true,
      render: (row) => row.model,
    },
    {
      key: 'provider',
      header: 'Provider',
      mono: true,
      render: (row) => row.modelProvider,
    },
    {
      key: 'account',
      header: 'Account alias',
      mono: true,
      render: (row) => row.accountAlias ?? <span className="muted">Unassigned</span>,
    },
    {
      key: 'source',
      header: 'Source',
      render: (row) => (
        <div className="inline-actions">
          <Badge tone={sourceBadgeTone(row.source)}>{row.source}</Badge>
          {row.source === 'project' && scopeType === 'project' && (
            <button
              type="button"
              className="secondary-button action-button-sm"
              disabled={controlsLocked || previewBusy}
              onClick={() => handleRestoreRoleInheritance(row.role)}
              aria-label={`Restore inheritance for ${DASHBOARD_ROLE_LABELS[row.role]}`}
            >
              Restore inheritance
            </button>
          )}
        </div>
      ),
    },
  ];

  const changeColumns: readonly DataTableColumn<DashboardAssignmentChange>[] = [
    {
      key: 'scope',
      header: 'Scope',
      mono: true,
      render: (change) => (change.scopeType === 'project' ? `project: ${change.projectKey}` : 'global'),
    },
    {
      key: 'status',
      header: 'Status',
      render: (change) => <StatusLabel status={change.status} />,
    },
    {
      key: 'assignments',
      header: 'Role changes',
      render: (change) => <div className="cell-stack"><span>{formatChangeAssignments(change)}</span></div>,
    },
    {
      key: 'pr',
      header: 'Routing PR',
      render: (change) => (
        <a href={change.pullRequest.url} target="_blank" rel="noreferrer">
          PR #{change.pullRequest.number}
          <Icon name="external" />
        </a>
      ),
    },
    {
      key: 'timing',
      header: 'Takes effect',
      render: (change) => <div className="cell-stack"><span>{effectiveTimingForChange(change)}</span></div>,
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

  return (
    <main className="page settings-page">
      <header className="page-heading">
        <h1>
          Agents &amp; Subscriptions
          <span className="count">{connectedCount} connected</span>
        </h1>
        <p>Connect provider subscriptions, preview role assignment overrides, and submit routing changes through human-approved PRs.</p>
      </header>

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

      <EvidenceCard icon="clock" title="When changes take effect">
        <div className="timing-grid">
          <div className="inset">
            <strong>Disconnecting a subscription</strong>
            <p>{agentsEffectiveTimingCopy.disconnect}</p>
          </div>
          <div className="inset">
            <strong>Role assignment routing changes</strong>
            <p>{agentsEffectiveTimingCopy.routingChange}</p>
          </div>
        </div>
      </EvidenceCard>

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

      <EvidenceCard
        icon="settings"
        title="Subscription accounts"
        meta={<Badge tone={connectedCount > 0 ? 'success' : 'warning'}>{connectedCount} available / {snapshot.accounts.length} total</Badge>}
      >
        <label className="field">
          Operator actor (recorded in audit log for connect, sign-in, disconnect, and routing PR changes)
          <input
            name="operatorActor"
            value={actor}
            onChange={(event) => setActor(event.target.value)}
            placeholder="operator@example.test"
            disabled={controlsLocked}
          />
        </label>

        {accountNotice && (
          <div className={`outcome ${accountNotice.tone}`} role="status">
            <Icon name={accountNotice.tone === 'accepted' ? 'check' : 'alert'} />
            <div><strong>{accountNotice.text}</strong></div>
          </div>
        )}

        <DataTable
          ariaLabel="Connected subscription accounts"
          caption="Connected subscription accounts"
          columns={accountColumns}
          rows={snapshot.accounts}
          rowKey={(account) => account.accountId}
          emptyTitle={agentsSettingsModeCopy.empty.title}
          emptyBody={agentsSettingsModeCopy.empty.body}
        />

        <form className="inset decision-form" onSubmit={(event) => void handleConnectSubmit(event)} aria-label="Connect subscription account">
          <h3>Connect or reconnect a subscription</h3>
          <div className="form-grid">
            <label className="field">
              Provider
              <select
                name="connectProvider"
                value={connectProvider}
                onChange={(event) => setConnectProvider(event.target.value as DashboardAgentProvider)}
                disabled={controlsLocked || connectSubmitting}
              >
                {DASHBOARD_AGENT_PROVIDERS.map((provider) => (
                  <option key={provider} value={provider}>{provider}</option>
                ))}
              </select>
            </label>
            <label className="field">
              Account alias
              <input
                name="connectAlias"
                value={connectAlias}
                onChange={(event) => setConnectAlias(event.target.value)}
                placeholder="claude-team@example.test"
                disabled={controlsLocked || connectSubmitting}
              />
            </label>
            <label className="field">
              Isolated configHome (absolute path)
              <input
                name="connectConfigHome"
                value={connectConfigHome}
                onChange={(event) => setConnectConfigHome(event.target.value)}
                placeholder={`/tmp/erwin-${connectProvider}-account`}
                disabled={controlsLocked || connectSubmitting}
              />
            </label>
            <label className="field">
              Adapter command (optional)
              <input
                name="connectCommand"
                value={connectCommand}
                onChange={(event) => setConnectCommand(event.target.value)}
                placeholder={connectProvider === 'claude-code' ? 'claude-agent-acp' : 'codex-acp'}
                disabled={controlsLocked || connectSubmitting}
              />
            </label>
            <label className="field">
              Workspace (optional)
              <input
                name="connectWorkspace"
                value={connectWorkspace}
                onChange={(event) => setConnectWorkspace(event.target.value)}
                placeholder="/tmp"
                disabled={controlsLocked || connectSubmitting}
              />
            </label>
            <label className="field">
              Billing choice
              <select
                name="billingChoice"
                value={billingChoice}
                onChange={(event) => setBillingChoice(event.target.value as DashboardBillingChoice)}
                disabled={controlsLocked || connectSubmitting}
              >
                <option value="subscription">Personal subscription</option>
                <option value="paid-api">Paid API (explicit opt-in)</option>
              </select>
            </label>
            {billingChoice === 'subscription' ? (
              <>
                <div className="full-width checkbox-row">
                  <label className="checkbox-field">
                    <input
                      type="checkbox"
                      checked={automationConfirmed}
                      onChange={(event) => setAutomationConfirmed(event.target.checked)}
                      disabled={controlsLocked || connectSubmitting}
                    />
                    Confirm provider subscription automation terms
                  </label>
                </div>
                <label className="field full-width">
                  Automation terms reference
                  <input
                    name="automationReference"
                    value={automationReference}
                    onChange={(event) => setAutomationReference(event.target.value)}
                    placeholder="Reviewed provider subscription automation terms"
                    disabled={controlsLocked || connectSubmitting}
                  />
                </label>
              </>
            ) : (
              <div className="full-width checkbox-row">
                <label className="checkbox-field">
                  <input
                    type="checkbox"
                    checked={paidApiOptIn}
                    onChange={(event) => setPaidApiOptIn(event.target.checked)}
                    disabled={controlsLocked || connectSubmitting}
                  />
                  Explicitly opt in to paid API billing (credentials come only from allowlisted process environment)
                </label>
              </div>
            )}
          </div>
          {connectError && <p className="form-error" role="alert"><Icon name="alert" />{connectError}</p>}
          <div className="card-actions">
            <button type="submit" className="primary-button" disabled={controlsLocked || connectSubmitting}>
              {connectSubmitting ? 'Connecting…' : 'Connect subscription'}
            </button>
          </div>
        </form>
      </EvidenceCard>

      <EvidenceCard
        icon="shield"
        title="Role assignments and override preview"
        meta={<StatusLabel status={validation.status} />}
      >
        <div className="form-grid">
          <label className="field">
            Assignment scope
            <select
              name="assignmentScope"
              value={scopeType}
              onChange={(event) => {
                const nextScope = event.target.value as 'global' | 'project';
                setScopeType(nextScope);
                if (state.status === 'ready') {
                  setDrafts(draftsFromEffective(state.data.effective.assignments, nextScope));
                }
              }}
              disabled={controlsLocked}
            >
              <option value="project">Project override</option>
              <option value="global">Global defaults</option>
            </select>
          </label>
          {scopeType === 'project' && (
            <label className="field">
              Project key
              <div className="inline-actions">
                <input
                  name="projectKey"
                  value={projectKey}
                  onChange={(event) => {
                    setProjectKey(event.target.value.toUpperCase());
                    setProjectKeyError(null);
                  }}
                  placeholder="PILOT"
                  disabled={controlsLocked}
                />
                <button
                  type="button"
                  className="secondary-button"
                  disabled={controlsLocked || !projectKey.trim()}
                  onClick={() => {
                    const normalized = projectKey.trim().toUpperCase();
                    if (!PROJECT_KEY_PATTERN.test(normalized)) {
                      setProjectKeyError('Project key must be 2–20 uppercase letters, digits, or underscores starting with a letter (e.g. PILOT).');
                      return;
                    }
                    setProjectKeyError(null);
                    setActiveProjectKey(normalized);
                  }}
                >
                  Load project
                </button>
              </div>
              {projectKeyError && <p className="form-error" role="alert"><Icon name="alert" />{projectKeyError}</p>}
              {!projectKeyError && projectKeyUnloaded && (
                <p className="form-error" role="status"><Icon name="alert" />Click Load project to switch from {activeProjectKey} before previewing or submitting.</p>
              )}
            </label>
          )}
        </div>

        {scopeType === 'project' && (
          <div className="inset">
            <div className="checkbox-row">
              <label className="checkbox-field">
                <input
                  type="checkbox"
                  checked={confidential}
                  onChange={(event) => {
                    setConfidential(event.target.checked);
                    setPolicyTouched(true);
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
                  }}
                  disabled={controlsLocked}
                />
                Permit openai
              </label>
            </div>
            {noPermittedProviders && (
              <p className="form-error" role="alert"><Icon name="alert" />Select at least one permitted provider for this project.</p>
            )}
            <label className="field">
              Fallback Implementer provider check (optional independence validation)
              <select
                name="fallbackImplementerProvider"
                value={fallbackImplementerProvider}
                onChange={(event) => setFallbackImplementerProvider(event.target.value)}
                disabled={controlsLocked}
              >
                <option value="">Use effective Implementer provider</option>
                <option value="anthropic">anthropic</option>
                <option value="openai">openai</option>
              </select>
            </label>
          </div>
        )}

        <DataTable
          ariaLabel="Effective role assignments"
          caption="Effective role assignments"
          columns={effectiveColumns}
          rows={effectiveRows}
          rowKey={(row) => row.role}
          highlightRow={(row) => row.source === 'project'}
        />

        {validation.status === 'valid' ? (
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
            const modelChoices = evaluatedModelNames(draft.agent);
            const accountChoices = accountsForAgent(draft.agent);
            const roleDisabled = controlsLocked || (scopeType === 'project' && !draft.override);
            return (
              <div className="role-editor-card" key={role} data-role-editor={role}>
                <div className="split">
                  <strong>{DASHBOARD_ROLE_LABELS[role]}</strong>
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
              </div>
            );
          })}
        </div>

        {previewError && <p className="form-error" role="alert"><Icon name="alert" />{previewError}</p>}

        <div className="card-actions">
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
          <button
            type="button"
            className="primary-button"
            disabled={controlsLocked || previewBusy || projectKeyUnloaded || noPermittedProviders}
            onClick={() => void runPreview(drafts)}
          >
            {previewBusy ? 'Previewing…' : 'Preview override'}
          </button>
        </div>
      </EvidenceCard>

      <EvidenceCard icon="pull" title="Routing PR submission and history">
        <form className="inset decision-form" onSubmit={(event) => void handleSubmitRoutingChange(event)} aria-label="Submit routing PR change">
          <h3>Submit validated routing change through a human-approved PR</h3>
          <div className="form-grid">
            <label className="field full-width">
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
                placeholder="Update PILOT Implementer routing"
                disabled={controlsLocked || changeSubmitting}
              />
            </label>
            <label className="field">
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
          {changeError && <p className="form-error" role="alert"><Icon name="alert" />{changeError}</p>}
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
              disabled={controlsLocked || changeSubmitting || validation.status !== 'valid' || projectKeyUnloaded || noPermittedProviders}
            >
              {changeSubmitting ? 'Submitting…' : 'Submit routing PR change'}
            </button>
          </div>
        </form>

        <DataTable
          ariaLabel="Routing PR changes"
          caption="Routing PR changes"
          columns={changeColumns}
          rows={snapshot.changes}
          rowKey={(change) => change.versionId}
          emptyTitle="No routing PR changes recorded"
          emptyBody="Preview an assignment change and submit it with a GitHub pull request to start human approval."
        />
      </EvidenceCard>
    </main>
  );
}
