import { useCallback, useMemo, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import type {
  AgentsPreviewState,
  ProjectPolicy,
  RoleAssignment,
  RoutingPrRecord,
  SubscriptionAccount,
} from './types/agents';
import {
  INITIAL_PILOT_ASSIGNMENTS,
  INITIAL_PILOT_POLICY,
  INITIAL_ROUTING_PRS,
  INITIAL_SUBSCRIPTION_ACCOUNTS,
} from './data/agentsData';
import { AgentsShell } from './components/agents/AgentsShell';
import { NoticeBanner, StateViewAgents } from './components/agents/AgentsNotice';
import { SubscriptionsView } from './components/agents/SubscriptionsView';
import { ConnectSubscriptionDrawer } from './components/agents/ConnectSubscriptionDrawer';
import { RolesView } from './components/agents/RolesView';
import { HistoryView } from './components/agents/HistoryView';

export function App() {
  const [activeTab, setActiveTab] = useState<'subscriptions' | 'roles' | 'history'>('subscriptions');
  const [previewState, setPreviewState] = useState<AgentsPreviewState>('populated');

  const [operatorActor, setOperatorActor] = useState('supervisor@example.test');
  const [projectKeyInput, setProjectKeyInput] = useState('PILOT');
  const [projectKey, setProjectKey] = useState('PILOT');

  const [accounts, setAccounts] = useState<SubscriptionAccount[]>(INITIAL_SUBSCRIPTION_ACCOUNTS as any);
  const [assignments, setAssignments] = useState<Record<string, RoleAssignment>>(INITIAL_PILOT_ASSIGNMENTS as any);
  const [policy, setPolicy] = useState<ProjectPolicy>(INITIAL_PILOT_POLICY as any);
  const [routingPrs, setRoutingPrs] = useState<RoutingPrRecord[]>(INITIAL_ROUTING_PRS as any);

  const [isConnectOpen, setIsConnectOpen] = useState(false);
  const [staleBannerAcknowledged, setStaleBannerAcknowledged] = useState(false);
  const [navNotice, setNavNotice] = useState<string | null>(null);

  const isStale = previewState === 'stale' && !staleBannerAcknowledged;

  const availableCount = useMemo(
    () => accounts.filter((a) => a.state === 'available').length,
    [accounts]
  );

  const hasOverrides = useMemo(
    () => Object.values(assignments).some((a) => a.source === 'project'),
    [assignments]
  );

  const handleRefresh = useCallback(() => {
    setPreviewState('populated');
    setStaleBannerAcknowledged(true);
    setNavNotice(null);
  }, []);

  const handleReset = useCallback(() => {
    setPreviewState('populated');
    setAccounts(INITIAL_SUBSCRIPTION_ACCOUNTS as any);
    setAssignments(INITIAL_PILOT_ASSIGNMENTS as any);
    setPolicy(INITIAL_PILOT_POLICY as any);
    setRoutingPrs(INITIAL_ROUTING_PRS as any);
    setProjectKey('PILOT');
    setProjectKeyInput('PILOT');
    setStaleBannerAcknowledged(false);
    setNavNotice(null);
  }, []);

  const handleTestAccount = useCallback((id: string) => {
    setAccounts((prev) =>
      prev.map((acc) =>
        acc.id === id ? { ...acc, validatedAt: '2026-12-16 12:00:00 UTC' } : acc
      )
    );
  }, []);

  const handleDisconnectAccount = useCallback((id: string) => {
    setAccounts((prev) =>
      prev.map((acc) =>
        acc.id === id
          ? {
              ...acc,
              state: 'disconnected',
              disconnectedAt: '2026-12-16 12:00:00 UTC',
              disconnectedBy: operatorActor,
              disconnectReason: 'Disconnected by operator',
            }
          : acc
      )
    );
  }, [operatorActor]);

  const handleAddAccount = useCallback((newAcc: SubscriptionAccount) => {
    setAccounts((prev) => [newAcc, ...prev]);
  }, []);

  const handleUpdateAssignment = useCallback((roleName: string, updated: RoleAssignment) => {
    setAssignments((prev) => ({ ...prev, [roleName]: updated }));
  }, []);

  const handleRestoreInheritance = useCallback((roleName: string) => {
    const def = INITIAL_PILOT_ASSIGNMENTS[roleName];
    if (def) {
      setAssignments((prev) => ({ ...prev, [roleName]: { ...def } }));
    }
  }, []);

  const handleRestoreAll = useCallback(() => {
    setAssignments({
      Planner: { ...INITIAL_PILOT_ASSIGNMENTS['Planner'] } as any,
      Implementer: { ...INITIAL_PILOT_ASSIGNMENTS['Implementer'] } as any,
      Reviewer: { ...INITIAL_PILOT_ASSIGNMENTS['Reviewer'] } as any,
    });
  }, []);

  const handleSubmitRoutingPr = useCallback((newPr: RoutingPrRecord) => {
    setRoutingPrs((prev) => [newPr, ...prev]);
  }, []);

  const hasCustomState =
    previewState !== 'populated' ||
    accounts.length !== INITIAL_SUBSCRIPTION_ACCOUNTS.length ||
    hasOverrides ||
    projectKey !== 'PILOT';

  return (
    <AgentsShell
      activeTab={activeTab}
      onTabChange={setActiveTab}
      accountsCount={accounts.length}
      availableCount={availableCount}
      hasOverrides={hasOverrides}
      routingPrsCount={routingPrs.length}
      previewState={previewState}
      onPreviewStateChange={(next) => {
        setPreviewState(next);
        if (next === 'stale') setStaleBannerAcknowledged(false);
      }}
      operatorActor={operatorActor}
      onOperatorActorChange={setOperatorActor}
      projectKeyInput={projectKeyInput}
      onProjectKeyInputChange={setProjectKeyInput}
      onLoadProject={() => {
        if (projectKeyInput.trim()) {
          setProjectKey(projectKeyInput.trim().toUpperCase());
        }
      }}
      onRefresh={handleRefresh}
      onReset={handleReset}
      hasCustomState={hasCustomState}
      onWorkspaceNavClick={(label) =>
        setNavNotice(
          `${label} is outside this single-screen prototype. Use Agents & Subscriptions to manage provider accounts, role policies, and routing PRs.`
        )
      }
    >
      <div className="space-y-6">
        {navNotice ? (
          <NoticeBanner
            tone="accent"
            title="Prototype scope"
            body={navNotice}
            action={
              <button
                type="button"
                onClick={() => setNavNotice(null)}
                aria-label="Dismiss notice"
                className="text-[var(--accent-text)] font-bold"
              >
                &times;
              </button>
            }
          />
        ) : null}

        {/* Stale Settings Banner */}
        {isStale ? (
          <NoticeBanner
            tone="warning"
            title="Settings changed in another session"
            body="Account claude-primary@example.test was disconnected by supervisor@example.test at 2026-12-16 11:45:00 UTC."
            action={
              <button
                type="button"
                onClick={() => setStaleBannerAcknowledged(true)}
                className="rounded-[var(--radius-md)] border border-[var(--warning-line)] bg-[var(--panel)] px-3 py-1.5 text-[12px] font-semibold text-[var(--warning-text)] transition hover:opacity-90 whitespace-nowrap"
              >
                Load current state
              </button>
            }
          />
        ) : null}

        {/* State Views */}
        {previewState === 'loading' ? (
          <StateViewAgents
            variant="loading"
            title="Loading agents and subscriptions"
            body="Fetching connected ACP subscription accounts, model catalogs, and project routing policies."
          />
        ) : previewState === 'empty' ? (
          <div className="space-y-5">
            <NoticeBanner
              tone="warning"
              title="Subscription setup required before starting Runs"
              body="Missing executable default accounts for: Planner (claude-code/Opus), Implementer (claude-code/Sonnet), Reviewer (codex/gpt-5.1-codex)"
            />
            <SubscriptionsView
              accounts={[]}
              onOpenConnectDrawer={() => setIsConnectOpen(true)}
              onTestAccount={() => {}}
              onDisconnectAccount={() => {}}
            />
          </div>
        ) : previewState === 'error' ? (
          <StateViewAgents
            variant="error"
            title="Agents and subscriptions unavailable"
            body="The Fastify control plane API could not be reached. Retry after the local stack is healthy."
            onRetry={handleRefresh}
          />
        ) : (
          /* Normal Populated / Active View */
          <>
            {activeTab === 'subscriptions' ? (
              <SubscriptionsView
                accounts={accounts}
                onOpenConnectDrawer={() => setIsConnectOpen(true)}
                onTestAccount={handleTestAccount}
                onDisconnectAccount={handleDisconnectAccount}
              />
            ) : null}

            {activeTab === 'roles' ? (
              <RolesView
                assignments={assignments}
                onUpdateAssignment={handleUpdateAssignment}
                onRestoreInheritance={handleRestoreInheritance}
                onRestoreAll={handleRestoreAll}
                accounts={accounts}
                policy={policy}
                onUpdatePolicy={setPolicy}
                onSubmitRoutingPr={handleSubmitRoutingPr}
                projectKey={projectKey}
              />
            ) : null}

            {activeTab === 'history' ? <HistoryView routingPrs={routingPrs} /> : null}
          </>
        )}
      </div>

      <ConnectSubscriptionDrawer
        isOpen={isConnectOpen}
        onClose={() => setIsConnectOpen(false)}
        onAddAccount={handleAddAccount}
      />
    </AgentsShell>
  );
}

export default App;
