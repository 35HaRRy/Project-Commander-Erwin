import { fixtureNow } from './dashboard-ui-contract';

export type DashboardAgentProvider = 'claude-code' | 'codex';
export type DashboardAssignmentRole = 'planner' | 'implementer' | 'reviewer';
export type DashboardAssignmentSource = 'default' | 'global' | 'project';
export type DashboardConnectionState = 'available' | 'unavailable' | 'disconnected';
export type DashboardBillingChoice = 'subscription' | 'paid-api';
export type DashboardChangeStatus = 'pending-approval' | 'active' | 'superseded' | 'rejected';
export type DashboardAgentsViewTab = 'subscriptions' | 'roles' | 'history';

export interface DashboardAgentsWorkspaceSummary {
  availableCount: number;
  totalCount: number;
  overrideCount: number;
  pendingPrCount: number;
  totalPrCount: number;
}

export const DASHBOARD_ASSIGNMENT_ROLES: readonly DashboardAssignmentRole[] = ['planner', 'implementer', 'reviewer'];
export const DASHBOARD_AGENT_PROVIDERS: readonly DashboardAgentProvider[] = ['claude-code', 'codex'];

export const DASHBOARD_ROLE_LABELS: Record<DashboardAssignmentRole, string> = {
  planner: 'Planner',
  implementer: 'Implementer',
  reviewer: 'Reviewer',
};

export interface DashboardSubscriptionRunReference {
  jiraKey: string;
  run: number;
  role: string;
  pinnedAt: string;
}

export type DashboardSubscriptionGrantMode='selected-projects'|'all-my-projects'|'no-project-access';
export interface DashboardSubscriptionAccount {
  accountId: string;
  projectAccess?:{mode:DashboardSubscriptionGrantMode;projectKeys:string[];revision:string};
  provider: DashboardAgentProvider;
  accountAlias: string;
  connectionState: DashboardConnectionState;
  billing: {
    choice: DashboardBillingChoice;
    subscriptionAutomation?: {
      confirmed?: boolean;
      confirmedAt?: string;
      reference?: string;
    };
    paidApiOptIn?: boolean;
    paidApiOptInAt?: string;
  };
  capabilities: {
    authentication?: {
      status?: string;
      methods?: { id: string; name?: string; type?: string; description?: string }[];
      note?: string;
    };
    acp?: {
      protocolVersion?: number | null;
      modelSelection?: string;
      availableModels?: { value: string; name?: string; description?: string }[];
    };
    quotaVisibility?: {
      status?: string;
      detail?: string;
    };
    sessionUsageVisibility?: {
      status?: string;
      detail?: string;
    };
  };
  validation: {
    validationId: string | null;
    status: 'available' | 'unavailable';
    validatedAt: string | null;
    unavailableReasons: { code?: string; detail?: string; message?: string }[];
    sample?: {
      sessionCreated?: boolean;
      modelSelectionVerified?: boolean;
    } | null;
  };
  connectedAt: string;
  disconnectedAt: string | null;
  disconnectActor: string | null;
  disconnectReason: string | null;
  createdAt: string;
  updatedAt: string;
  runReferences: DashboardSubscriptionRunReference[];
}

export interface DashboardDecisionOption {
  decisionKey: string;
  role: DashboardAssignmentRole;
  agent: DashboardAgentProvider;
  model: string;
  modelProvider: string;
  tier: 'cheap' | 'mid' | 'top';
  defaultRank: number;
  execution: Record<string, unknown>;
}

export interface DashboardExecutableDecision extends DashboardDecisionOption {
  accountAlias: string;
}

export interface DashboardDecisionTable {
  setupRequired: boolean;
  setup: {
    action: 'connect-subscription-accounts' | 'none';
    missingDefaults: { role: DashboardAssignmentRole; agent: DashboardAgentProvider; model: string }[];
  };
  catalog: DashboardDecisionOption[];
  assignments: DashboardExecutableDecision[];
}

export interface DashboardModelCatalogEntry {
  model: string;
  provider: string;
  tier: 'cheap' | 'mid' | 'top';
  free: boolean;
  agents: DashboardAgentProvider[];
  evaluated: boolean;
  evaluationReference: string;
}

export interface DashboardEffectiveRoleAssignment {
  role: DashboardAssignmentRole;
  agent: DashboardAgentProvider;
  model: string;
  accountAlias: string | null;
  modelProvider: string;
  source: DashboardAssignmentSource;
  sourceVersionId: string | null;
}

export interface DashboardValidationIssue {
  code: string;
  role?: DashboardAssignmentRole;
  detail: string;
}

export interface DashboardAssignmentValidation {
  status: 'valid' | 'invalid';
  issues: DashboardValidationIssue[];
}

export interface DashboardEffectiveAssignmentsResponse {
  projectKey: string | null;
  assignments: Record<DashboardAssignmentRole, DashboardEffectiveRoleAssignment>;
  validation: DashboardAssignmentValidation;
}

export interface DashboardRoleSelection {
  agent: DashboardAgentProvider;
  model: string;
  accountAlias: string;
}

export interface DashboardPullRequestEvidence {
  url: string;
  number: number;
  title?: string;
  verification?: unknown;
}

export interface DashboardAssignmentChange {
  versionId: string;
  scopeType: 'global' | 'project';
  projectKey: string | null;
  status: DashboardChangeStatus;
  assignments: Partial<Record<DashboardAssignmentRole, DashboardRoleSelection>>;
  projectPolicy: { confidential?: boolean; permittedProviders?: string[] } | null;
  pullRequest: DashboardPullRequestEvidence;
  summary: string;
  createdBy: string;
  createdAt: string;
  approval: {
    approvedBy: string;
    approvedAt: string;
    pullRequest: DashboardPullRequestEvidence;
  } | null;
  activatedAt: string | null;
  activatedBy: string | null;
  supersededAt: string | null;
  approvalMarker?: string;
  approvalArtifact?: {
    path: string;
    content: string;
    approvalMarker: string;
  };
}

export interface DashboardStaleNotice {
  title: string;
  body: string;
  detail: string;
}

export interface DashboardAgentsSettingsSnapshot {
  generatedAt: string;
  accounts: DashboardSubscriptionAccount[];
  decisionTable: DashboardDecisionTable;
  models: DashboardModelCatalogEntry[];
  effective: DashboardEffectiveAssignmentsResponse;
  changes: DashboardAssignmentChange[];
  staleNotice: DashboardStaleNotice | null;
}

export const agentsSettingsModeCopy = {
  loading: {
    title: 'Loading agents and subscriptions',
    body: 'Waiting for subscription accounts, executable decision table, and effective role assignments from Fastify.',
  },
  empty: {
    title: 'No subscription accounts connected',
    body: 'Connect verified Claude Code and Codex accounts to populate the executable decision table before starting Runs.',
  },
  error: {
    title: 'Agents and subscriptions unavailable',
    body: 'The Fastify API could not be reached. Retry after the local stack is healthy.',
  },
  stale: {
    title: 'Settings changed in another session',
    body: 'An account was disconnected or a routing version was superseded since this screen loaded. Load current state before applying changes.',
  },
} as const;

export const agentsEffectiveTimingCopy = {
  disconnect: 'Disconnecting an account removes PC Erwin access immediately. Active Runs keep their pinned reference and fail closed instead of falling back.',
  routingChange: 'Role assignment changes take effect only after a human-approved routing PR is activated, and apply exclusively to newly started Runs. Active Runs keep the assignments pinned when they started.',
} as const;

const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9_]{1,19}$/;
const GITHUB_PR_PATH = /^\/[^/]+\/[^/]+\/pull\/(\d+)$/;

export function parseGithubPrNumber(urlText: string): number | null {
  try {
    const parsed = new URL(urlText.trim());
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com' || parsed.username || parsed.password) {
      return null;
    }
    const match = GITHUB_PR_PATH.exec(parsed.pathname);
    if (!match) return null;
    const number = Number(match[1]);
    return Number.isInteger(number) && number >= 1 ? number : null;
  } catch {
    return null;
  }
}

export interface ConnectSubscriptionValidationInput {
  actor: string;
  provider: DashboardAgentProvider;
  accountAlias: string;
  configHome: string;
  billingChoice: DashboardBillingChoice;
  automationConfirmed: boolean;
  automationReference: string;
  paidApiOptIn: boolean;
}

export function validateConnectSubscriptionInput(input: ConnectSubscriptionValidationInput): string | null {
  if (!input.actor.trim()) return 'Operator actor is required.';
  if (!input.accountAlias.trim()) return 'Account alias is required.';
  const configHome = input.configHome.trim();
  if (!configHome || !configHome.startsWith('/')) {
    return 'An isolated absolute configHome path is required.';
  }
  if (input.billingChoice === 'subscription') {
    if (!input.automationConfirmed) {
      return 'Confirm provider subscription automation terms before connecting.';
    }
    if (!input.automationReference.trim()) {
      return 'A subscription automation terms reference is required.';
    }
  } else if (!input.paidApiOptIn) {
    return 'Explicitly opt in to paid API billing before connecting.';
  }
  return null;
}

export function validateRoutingPullRequestInput(input: {
  actor: string;
  scopeType: 'global' | 'project';
  projectKey: string;
  pullRequestUrl: string;
}): string | null {
  if (!input.actor.trim()) return 'Operator actor is required.';
  if (input.scopeType === 'project' && !PROJECT_KEY_PATTERN.test(input.projectKey.trim())) {
    return 'Project key must be an uppercase Jira project key (for example PILOT).';
  }
  if (parseGithubPrNumber(input.pullRequestUrl) === null) {
    return 'Provide a valid GitHub pull request URL (https://github.com/<owner>/<repo>/pull/<number>).';
  }
  return null;
}

export function parseAgentsViewTab(raw: string | null | undefined): DashboardAgentsViewTab {
  if (raw === 'roles' || raw === 'history') return raw;
  return 'subscriptions';
}

export function summarizeAgentsWorkspace(
  snapshot: Pick<DashboardAgentsSettingsSnapshot, 'accounts' | 'effective' | 'changes'>,
): DashboardAgentsWorkspaceSummary {
  const availableCount = snapshot.accounts.filter((account) => account.connectionState === 'available').length;
  const overrideCount = DASHBOARD_ASSIGNMENT_ROLES.filter(
    (role) => snapshot.effective.assignments[role].source === 'project',
  ).length;
  const pendingPrCount = snapshot.changes.filter((change) => change.status === 'pending-approval').length;
  return {
    availableCount,
    totalCount: snapshot.accounts.length,
    overrideCount,
    pendingPrCount,
    totalPrCount: snapshot.changes.length,
  };
}

export function formatAccountModelNames(account: Pick<DashboardSubscriptionAccount, 'capabilities'>): string {
  const models = account.capabilities.acp?.availableModels ?? [];
  if (!models.length) return '0 models';
  return models.map((model) => model.name || model.value).join(', ');
}

export function countAffectedPinnedRuns(runReferences: readonly DashboardSubscriptionRunReference[]): number {
  const runs = new Set<string>();
  for (const reference of runReferences) {
    runs.add(`${reference.jiraKey}#${reference.run}`);
  }
  return runs.size;
}

const fixtureCatalog: DashboardDecisionOption[] = [
  {
    decisionKey: 'planner:claude-code:Opus',
    role: 'planner',
    agent: 'claude-code',
    model: 'Opus',
    modelProvider: 'anthropic',
    tier: 'top',
    defaultRank: 1,
    execution: { readOnly: true },
  },
  {
    decisionKey: 'planner:claude-code:Sonnet',
    role: 'planner',
    agent: 'claude-code',
    model: 'Sonnet',
    modelProvider: 'anthropic',
    tier: 'mid',
    defaultRank: 2,
    execution: { readOnly: true },
  },
  {
    decisionKey: 'implementer:claude-code:Sonnet',
    role: 'implementer',
    agent: 'claude-code',
    model: 'Sonnet',
    modelProvider: 'anthropic',
    tier: 'mid',
    defaultRank: 1,
    execution: { isolatedWorktree: true },
  },
  {
    decisionKey: 'implementer:claude-code:Opus',
    role: 'implementer',
    agent: 'claude-code',
    model: 'Opus',
    modelProvider: 'anthropic',
    tier: 'top',
    defaultRank: 2,
    execution: { isolatedWorktree: true },
  },
  {
    decisionKey: 'reviewer:codex:gpt-5.1-codex',
    role: 'reviewer',
    agent: 'codex',
    model: 'gpt-5.1-codex',
    modelProvider: 'openai',
    tier: 'top',
    defaultRank: 1,
    execution: { readOnly: true },
  },
];

const fixtureModels: DashboardModelCatalogEntry[] = [
  { model: 'Haiku', provider: 'anthropic', tier: 'cheap', free: false, agents: ['claude-code'], evaluated: true, evaluationReference: 'stage1-routing@1.0.0' },
  { model: 'Sonnet', provider: 'anthropic', tier: 'mid', free: false, agents: ['claude-code'], evaluated: true, evaluationReference: 'stage1-routing@1.0.0' },
  { model: 'Opus', provider: 'anthropic', tier: 'top', free: false, agents: ['claude-code'], evaluated: true, evaluationReference: 'stage1-routing@1.0.0' },
  { model: 'gpt-5.1-codex', provider: 'openai', tier: 'top', free: false, agents: ['codex'], evaluated: true, evaluationReference: 'stage-1-development Agents and Subscriptions default' },
  { model: 'DeepSeek V4.1 Flash Free', provider: 'opencode', tier: 'cheap', free: true, agents: [], evaluated: false, evaluationReference: 'stage1-routing@1.0.0 candidate; data terms unevaluated' },
];

const fixtureAccounts: DashboardSubscriptionAccount[] = [
  {
    accountId: '11111111-1111-4111-8111-111111111111',
    provider: 'claude-code',
    accountAlias: 'claude-primary@example.test',
    connectionState: 'available',
    billing: {
      choice: 'subscription',
      subscriptionAutomation: {
        confirmed: true,
        confirmedAt: '2026-12-15T09:00:00.000Z',
        reference: 'Reviewed Anthropic automation terms',
      },
    },
    capabilities: {
      authentication: { status: 'verified', methods: [] },
      acp: {
        protocolVersion: 1,
        modelSelection: 'verified',
        availableModels: [
          { value: 'claude-opus-4-6', name: 'Opus' },
          { value: 'claude-sonnet-4-6', name: 'Sonnet' },
          { value: 'claude-haiku-4-5', name: 'Haiku' },
        ],
      },
      quotaVisibility: {
        status: 'unavailable',
        detail: 'ACP v1 does not expose remaining 5-hour or weekly quota.',
      },
    },
    validation: {
      validationId: 'val-claude-01',
      status: 'available',
      validatedAt: '2026-12-16T10:00:00.000Z',
      unavailableReasons: [],
      sample: { sessionCreated: true, modelSelectionVerified: true },
    },
    connectedAt: '2026-12-15T09:00:00.000Z',
    disconnectedAt: null,
    disconnectActor: null,
    disconnectReason: null,
    createdAt: '2026-12-15T09:00:00.000Z',
    updatedAt: '2026-12-16T10:00:00.000Z',
    runReferences: [
      { jiraKey: 'BETA-42', run: 2, role: 'implementer', pinnedAt: '2026-12-16T08:00:00.000Z' },
    ],
  },
  {
    accountId: '22222222-2222-4222-8222-222222222222',
    provider: 'codex',
    accountAlias: 'codex-reviewer@example.test',
    connectionState: 'available',
    billing: {
      choice: 'subscription',
      subscriptionAutomation: {
        confirmed: true,
        confirmedAt: '2026-12-15T09:15:00.000Z',
        reference: 'Reviewed OpenAI Codex automation terms',
      },
    },
    capabilities: {
      authentication: { status: 'verified', methods: [] },
      acp: {
        protocolVersion: 1,
        modelSelection: 'verified',
        availableModels: [{ value: 'gpt-5.1-codex', name: 'gpt-5.1-codex' }],
      },
      quotaVisibility: {
        status: 'unavailable',
        detail: 'ACP v1 does not expose remaining 5-hour or weekly quota.',
      },
    },
    validation: {
      validationId: 'val-codex-01',
      status: 'available',
      validatedAt: '2026-12-16T10:05:00.000Z',
      unavailableReasons: [],
      sample: { sessionCreated: true, modelSelectionVerified: true },
    },
    connectedAt: '2026-12-15T09:15:00.000Z',
    disconnectedAt: null,
    disconnectActor: null,
    disconnectReason: null,
    createdAt: '2026-12-15T09:15:00.000Z',
    updatedAt: '2026-12-16T10:05:00.000Z',
    runReferences: [
      { jiraKey: 'BETA-42', run: 2, role: 'reviewer', pinnedAt: '2026-12-16T08:00:00.000Z' },
    ],
  },
  {
    accountId: '33333333-3333-4333-8333-333333333333',
    provider: 'claude-code',
    accountAlias: 'claude-legacy@example.test',
    connectionState: 'disconnected',
    billing: {
      choice: 'paid-api',
      paidApiOptIn: true,
      paidApiOptInAt: '2026-12-10T14:00:00.000Z',
    },
    capabilities: {
      authentication: { status: 'verified', methods: [] },
      acp: { protocolVersion: 1, modelSelection: 'verified', availableModels: [] },
      quotaVisibility: { status: 'unavailable', detail: 'Disconnected account.' },
    },
    validation: {
      validationId: 'val-claude-legacy',
      status: 'unavailable',
      validatedAt: '2026-12-12T10:00:00.000Z',
      unavailableReasons: [],
      sample: { sessionCreated: true, modelSelectionVerified: true },
    },
    connectedAt: '2026-12-10T14:00:00.000Z',
    disconnectedAt: '2026-12-14T16:30:00.000Z',
    disconnectActor: 'supervisor@example.test',
    disconnectReason: 'Rotated to personal subscription account',
    createdAt: '2026-12-10T14:00:00.000Z',
    updatedAt: '2026-12-14T16:30:00.000Z',
    runReferences: [
      { jiraKey: 'ALPHA-99', run: 1, role: 'planner', pinnedAt: '2026-12-11T09:00:00.000Z' },
    ],
  },
];

const fixtureChanges: DashboardAssignmentChange[] = [
  {
    versionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    scopeType: 'project',
    projectKey: 'PILOT',
    status: 'pending-approval',
    assignments: {
      implementer: { agent: 'claude-code', model: 'Opus', accountAlias: 'claude-primary@example.test' },
    },
    projectPolicy: { confidential: false, permittedProviders: ['anthropic', 'openai'] },
    pullRequest: {
      url: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/104',
      number: 104,
      title: 'Use Opus Implementer override for PILOT',
    },
    summary: 'Escalate PILOT implementer to Opus for high-complexity tasks.',
    createdBy: 'supervisor@example.test',
    createdAt: '2026-12-16T11:15:00.000Z',
    approval: null,
    activatedAt: null,
    activatedBy: null,
    supersededAt: null,
  },
  {
    versionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    scopeType: 'project',
    projectKey: 'PILOT',
    status: 'active',
    assignments: {
      implementer: { agent: 'claude-code', model: 'Opus', accountAlias: 'claude-primary@example.test' },
    },
    projectPolicy: { confidential: false, permittedProviders: ['anthropic', 'openai'] },
    pullRequest: {
      url: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/91',
      number: 91,
      title: 'Initial PILOT project override',
    },
    summary: 'Approved PILOT project override.',
    createdBy: 'supervisor@example.test',
    createdAt: '2026-12-15T14:00:00.000Z',
    approval: {
      approvedBy: 'lead-reviewer',
      approvedAt: '2026-12-15T14:30:00.000Z',
      pullRequest: {
        url: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/91',
        number: 91,
        title: 'Initial PILOT project override',
      },
    },
    activatedAt: '2026-12-15T14:35:00.000Z',
    activatedBy: 'supervisor@example.test',
    supersededAt: null,
  },
];

export function fixtureAgentsSettings(mode: 'settings' | 'empty' | 'stale' = 'settings'): DashboardAgentsSettingsSnapshot {
  if (mode === 'empty') {
    return {
      generatedAt: fixtureNow,
      accounts: [],
      decisionTable: {
        setupRequired: true,
        setup: {
          action: 'connect-subscription-accounts',
          missingDefaults: [
            { role: 'planner', agent: 'claude-code', model: 'Opus' },
            { role: 'implementer', agent: 'claude-code', model: 'Sonnet' },
            { role: 'reviewer', agent: 'codex', model: 'gpt-5.1-codex' },
          ],
        },
        catalog: fixtureCatalog,
        assignments: [],
      },
      models: fixtureModels,
      effective: {
        projectKey: 'PILOT',
        assignments: {
          planner: { role: 'planner', agent: 'claude-code', model: 'Opus', accountAlias: null, modelProvider: 'anthropic', source: 'default', sourceVersionId: null },
          implementer: { role: 'implementer', agent: 'claude-code', model: 'Sonnet', accountAlias: null, modelProvider: 'anthropic', source: 'default', sourceVersionId: null },
          reviewer: { role: 'reviewer', agent: 'codex', model: 'gpt-5.1-codex', accountAlias: null, modelProvider: 'openai', source: 'default', sourceVersionId: null },
        },
        validation: {
          status: 'invalid',
          issues: [
            { code: 'account-missing', role: 'planner', detail: 'Role planner has no connected account alias.' },
            { code: 'account-missing', role: 'implementer', detail: 'Role implementer has no connected account alias.' },
            { code: 'account-missing', role: 'reviewer', detail: 'Role reviewer has no connected account alias.' },
          ],
        },
      },
      changes: [],
      staleNotice: null,
    };
  }

  const executableAssignments: DashboardExecutableDecision[] = fixtureCatalog.map((option) => ({
    ...option,
    accountAlias: option.agent === 'claude-code' ? 'claude-primary@example.test' : 'codex-reviewer@example.test',
  }));

  return {
    generatedAt: fixtureNow,
    accounts: fixtureAccounts,
    decisionTable: {
      setupRequired: false,
      setup: { action: 'none', missingDefaults: [] },
      catalog: fixtureCatalog,
      assignments: executableAssignments,
    },
    models: fixtureModels,
    effective: {
      projectKey: 'PILOT',
      assignments: {
        planner: {
          role: 'planner',
          agent: 'claude-code',
          model: 'Opus',
          accountAlias: 'claude-primary@example.test',
          modelProvider: 'anthropic',
          source: 'default',
          sourceVersionId: null,
        },
        implementer: {
          role: 'implementer',
          agent: 'claude-code',
          model: 'Opus',
          accountAlias: 'claude-primary@example.test',
          modelProvider: 'anthropic',
          source: 'project',
          sourceVersionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        },
        reviewer: {
          role: 'reviewer',
          agent: 'codex',
          model: 'gpt-5.1-codex',
          accountAlias: 'codex-reviewer@example.test',
          modelProvider: 'openai',
          source: 'default',
          sourceVersionId: null,
        },
      },
      validation: { status: 'valid', issues: [] },
    },
    changes: fixtureChanges,
    staleNotice: mode === 'stale'
      ? {
          title: agentsSettingsModeCopy.stale.title,
          body: agentsSettingsModeCopy.stale.body,
          detail: 'Account claude-primary@example.test was disconnected by supervisor@example.test at 2026-12-16 11:45:00 UTC.',
        }
      : null,
  };
}

export interface DashboardReviewConsent {
  consentId: string;
  kind: 'standing' | 'outage';
  status: 'active' | 'revoked' | 'expired';
  grantedBy: string;
  grantedAt: string;
  endedBy: string | null;
  endedAt: string | null;
  endReason: 'revoked' | 'second-provider-available' | 'interruption-ended' | null;
}

export interface DashboardReviewConsentState {
  projectKey: string;
  policyMissing: boolean;
  reviewer:
    | { status: 'held'; reason: 'no-second-provider' | 'provider-outage'; continueAvailable: boolean }
    | { status: 'selected'; agent: DashboardAgentProvider; model: string; separation: 'different-provider' | 'different-model' | 'isolated-session' };
  activeConsent: DashboardReviewConsent | null;
  history: DashboardReviewConsent[];
  holds: { jiraKey: string; run: number; stage: 'intake' | 'independent-review'; reason: string; heldAt: string }[];
}

export function describeReviewConsent(state: DashboardReviewConsentState): { title: string; body: string } {
  if (state.policyMissing) {
    return {
      title: 'Project policy is missing',
      body: 'Set confidentiality and permitted providers for this Project. Model calls are blocked until then.',
    };
  }
  if (state.reviewer.status === 'selected') {
    if (state.reviewer.separation === 'different-provider') {
      return {
        title: 'Reviews use a separate provider',
        body: `${state.reviewer.agent} reviews with ${state.reviewer.model}.`
          + (state.holds.length > 0
            ? ' Runs admitted under an earlier provider policy may remain held because their pinned policy cannot be widened. If a Run stays held after policy re-evaluation, cancel it and start a new Run under the current Project policy; Project Continue cannot override a pinned policy.'
            : ''),
      };
    }
    return {
      title: state.activeConsent?.kind === 'outage' ? 'Temporary same-provider review is active' : 'Same-provider review is active',
      body: state.activeConsent?.kind === 'outage'
        ? 'This consent ends when the provider interruption ends.'
        : 'This consent ends when a second provider becomes available.',
    };
  }
  const cause = state.reviewer.reason === 'provider-outage'
    ? 'The separate review provider is interrupted.'
    : 'No second provider is available for independent review.';
  return {
    title: 'New work is held',
    body: state.reviewer.continueAvailable
      ? `${cause} Connect or restore a provider, or select Continue to review in an isolated read-only session on the same provider. Privacy, billing and human PR approval still apply.`
      : `${cause} No connected reviewer meets the Project rules, so Continue is unavailable. Connect or restore a permitted provider.`,
  };
}
