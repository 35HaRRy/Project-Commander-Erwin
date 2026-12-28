import type { ProviderSlug, RoleAssignment } from '../types/agents';

export const INITIAL_FIXED_CLOCK = '2026-12-16T12:00:00.000Z';
export const FIXED_OPERATOR_ACTOR = 'supervisor@example.test';

export const INITIAL_SUBSCRIPTION_ACCOUNTS: Array<{
  id: string;
  alias: string;
  provider: ProviderSlug;
  billing: 'subscription' | 'paid-api';
  state: 'available' | 'disconnected';
  auth: 'verified';
  acp: 'v1';
  modelCount: number;
  models: string[];
  quotaDetail: string;
  validatedAt: string;
  pinnedRun: string;
  termsConfirmedAt?: string;
  termsRef?: string;
  disconnectedAt?: string;
  disconnectedBy?: string;
  disconnectReason?: string;
}> = [
  {
    id: 'acc-claude-primary',
    alias: 'claude-primary@example.test',
    provider: 'claude-code',
    billing: 'subscription',
    state: 'available',
    auth: 'verified',
    acp: 'v1',
    modelCount: 3,
    models: ['Opus', 'Sonnet', 'Haiku'],
    quotaDetail: 'ACP v1 does not expose remaining 5-hour or weekly quota.',
    validatedAt: '2026-12-16 10:00:00 UTC',
    pinnedRun: 'BETA-42 Run #2 (implementer)',
    termsConfirmedAt: '2026-12-15 09:00:00 UTC',
    termsRef: 'Reviewed Anthropic automation terms',
  },
  {
    id: 'acc-codex-reviewer',
    alias: 'codex-reviewer@example.test',
    provider: 'codex',
    billing: 'subscription',
    state: 'available',
    auth: 'verified',
    acp: 'v1',
    modelCount: 1,
    models: ['gpt-5.1-codex'],
    quotaDetail: 'ACP v1 does not expose remaining 5-hour or weekly quota.',
    validatedAt: '2026-12-16 10:05:00 UTC',
    pinnedRun: 'BETA-42 Run #2 (reviewer)',
    termsConfirmedAt: '2026-12-15 09:15:00 UTC',
    termsRef: 'Reviewed OpenAI Codex automation terms',
  },
  {
    id: 'acc-claude-legacy',
    alias: 'claude-legacy@example.test',
    provider: 'claude-code',
    billing: 'paid-api',
    state: 'disconnected',
    auth: 'verified',
    acp: 'v1',
    modelCount: 0,
    models: [],
    quotaDetail: 'Disconnected account.',
    validatedAt: '2026-12-12 10:00:00 UTC',
    pinnedRun: 'ALPHA-99 Run #1 (planner)',
    disconnectedAt: '2026-12-14 16:30:00 UTC',
    disconnectedBy: 'supervisor@example.test',
    disconnectReason: 'Rotated to personal subscription account',
  },
];

export const MODEL_CATALOG: Array<{
  id: string;
  name: string;
  provider: ProviderSlug;
  tier: 'cheap' | 'mid' | 'top';
  agent: ProviderSlug;
  free?: boolean;
  evaluated: boolean;
}> = [
  { id: 'Haiku', name: 'Haiku', provider: 'claude-code', tier: 'cheap', agent: 'claude-code', evaluated: true },
  { id: 'Sonnet', name: 'Sonnet', provider: 'claude-code', tier: 'mid', agent: 'claude-code', evaluated: true },
  { id: 'Opus', name: 'Opus', provider: 'claude-code', tier: 'top', agent: 'claude-code', evaluated: true },
  { id: 'gpt-5.1-codex', name: 'gpt-5.1-codex', provider: 'codex', tier: 'top', agent: 'codex', evaluated: true },
  { id: 'DeepSeek V4.1 Flash Free', name: 'DeepSeek V4.1 Flash Free', provider: 'opencode' as any, tier: 'cheap', agent: 'codex', free: true, evaluated: false },
];

export const GLOBAL_DEFAULT_ASSIGNMENTS: Record<string, RoleAssignment> = {
  Planner: {
    role: 'Planner',
    agent: 'claude-code',
    model: 'Opus',
    provider: 'claude-code',
    accountAlias: 'claude-primary@example.test',
    source: 'default',
  },
  Implementer: {
    role: 'Implementer',
    agent: 'claude-code',
    model: 'Sonnet',
    provider: 'claude-code',
    accountAlias: 'claude-primary@example.test',
    source: 'default',
  },
  Reviewer: {
    role: 'Reviewer',
    agent: 'codex',
    model: 'gpt-5.1-codex',
    provider: 'codex',
    accountAlias: 'codex-reviewer@example.test',
    source: 'default',
  },
};

export const INITIAL_PILOT_ASSIGNMENTS: Record<string, RoleAssignment> = {
  Planner: {
    role: 'Planner',
    agent: 'claude-code',
    model: 'Opus',
    provider: 'claude-code',
    accountAlias: 'claude-primary@example.test',
    source: 'default',
  },
  Implementer: {
    role: 'Implementer',
    agent: 'claude-code',
    model: 'Opus',
    provider: 'claude-code',
    accountAlias: 'claude-primary@example.test',
    source: 'project',
    version: 'bbbbbbbb',
  },
  Reviewer: {
    role: 'Reviewer',
    agent: 'codex',
    model: 'gpt-5.1-codex',
    provider: 'codex',
    accountAlias: 'codex-reviewer@example.test',
    source: 'default',
  },
};

export const INITIAL_PILOT_POLICY = {
  key: 'PILOT',
  confidentialBlocked: false,
  permittedProviders: ['claude-code', 'codex'] as ProviderSlug[],
  fallbackProviderCheck: 'use-effective' as const,
};

export const INITIAL_ROUTING_PRS = [
  {
    id: 'pr-104',
    scope: 'project: PILOT',
    status: 'pending-approval' as const,
    summaryText: 'Implementer: claude-code/Opus',
    prNumber: 104,
    prUrl: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/104',
    prTitle: 'Use Opus Implementer override for PILOT',
    takesEffectText: 'Takes effect for new Runs after human PR approval and activation',
    createdAt: '2026-12-16 11:30:00 UTC',
  },
  {
    id: 'pr-91',
    scope: 'project: PILOT',
    status: 'active' as const,
    summaryText: 'Implementer: claude-code/Opus',
    prNumber: 91,
    prUrl: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/91',
    prTitle: 'Initial PILOT project override',
    takesEffectText: 'Active for new Runs since 2026-12-15 14:35:00 UTC',
    createdAt: '2026-12-15 14:30:00 UTC',
    approvedBy: 'lead-reviewer',
  },
];
