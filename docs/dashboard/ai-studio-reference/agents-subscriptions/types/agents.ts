export type ProviderSlug = 'claude-code' | 'codex' | 'anthropic' | 'openai' | 'opencode';

export type BillingKind = 'subscription' | 'paid-api';

export type AccountState = 'available' | 'disconnected';

export type RoleName = 'Planner' | 'Implementer' | 'Reviewer';

export type AssignmentSource = 'default' | 'project';

export type ModelTier = 'cheap' | 'mid' | 'top';

export type PrStatus = 'pending-approval' | 'active';

export type AgentsPreviewState = 'populated' | 'loading' | 'empty' | 'error' | 'stale';

export interface SubscriptionAccount {
  id: string;
  alias: string;
  provider: ProviderSlug;
  billing: BillingKind;
  state: AccountState;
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
}

export interface ModelOption {
  id: string;
  name: string;
  provider: ProviderSlug;
  tier: ModelTier;
  agent: ProviderSlug;
  free?: boolean;
  evaluated: boolean;
}

export interface RoleAssignment {
  role: RoleName;
  agent: ProviderSlug;
  model: string;
  provider: ProviderSlug;
  accountAlias: string;
  source: AssignmentSource;
  version?: string;
}

export interface ProjectPolicy {
  key: string;
  confidentialBlocked: boolean;
  permittedProviders: ProviderSlug[];
  fallbackProviderCheck: 'use-effective' | ProviderSlug;
}

export interface RoutingPrRecord {
  id: string;
  scope: string;
  status: PrStatus;
  summaryText: string;
  prNumber: number;
  prUrl: string;
  prTitle: string;
  takesEffectText: string;
  createdAt: string;
  approvedBy?: string;
}

export interface ValidationResult {
  isValid: boolean;
  errorCode?:
    | 'reviewer-provider-not-independent'
    | 'model-not-evaluated'
    | 'confidential-free-model-blocked'
    | 'provider-not-permitted'
    | 'account-missing';
  message?: string;
}
