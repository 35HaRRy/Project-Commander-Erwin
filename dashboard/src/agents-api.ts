import type {
  DashboardAgentProvider,
  DashboardAssignmentChange,
  DashboardAssignmentRole,
  DashboardAssignmentValidation,
  DashboardBillingChoice,
  DashboardDecisionTable,
  DashboardEffectiveAssignmentsResponse,
  DashboardModelCatalogEntry,
  DashboardReviewConsentState,
  DashboardRoleSelection,
  DashboardSubscriptionAccount, DashboardSubscriptionGrantMode,
} from '../../src/dashboard-agents-contract';
import { getCsrfToken } from './auth-api';

export class AgentsApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly validation?: DashboardAssignmentValidation;

  constructor(message: string, status: number, code?: string, validation?: DashboardAssignmentValidation) {
    super(message);
    this.name = 'AgentsApiError';
    this.status = status;
    this.code = code;
    this.validation = validation;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const method = (init?.method ?? 'GET').toUpperCase();
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const csrfToken = await getCsrfToken();
    if (csrfToken) headers['x-csrf-token'] = csrfToken;
  }
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
  });
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) {
    const message = typeof body.message === 'string' ? body.message : `Request failed with HTTP ${response.status}`;
    const code = typeof body.code === 'string' ? body.code : undefined;
    const validation = body.validation as DashboardAssignmentValidation | undefined;
    throw new AgentsApiError(message, response.status, code, validation);
  }
  return body as T;
}

export async function listSubscriptionAccounts(includeDisconnected = true): Promise<DashboardSubscriptionAccount[]> {
  const query = includeDisconnected ? '?includeDisconnected=true' : '?includeDisconnected=false';
  const result = await requestJson<{ accounts: DashboardSubscriptionAccount[] }>(`/subscription-accounts${query}`);
  return result.accounts;
}

export interface ConnectSubscriptionPayload {
  provider: DashboardAgentProvider;
  accountAlias: string;
  actor: string;
  command?: string;
  args?: string[];
  workspace?: string;
  configHome?: string;
  billing: {
    choice: DashboardBillingChoice;
    subscriptionAutomation?: {
      confirmed: boolean;
      confirmedAt: string;
      reference: string;
    };
    paidApiOptIn?: boolean;
    paidApiOptInAt?: string;
  };
}

export function connectSubscriptionAccount(payload: ConnectSubscriptionPayload): Promise<DashboardSubscriptionAccount> {
  return requestJson<DashboardSubscriptionAccount>('/subscription-accounts', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function testSubscriptionAccount(accountId: string): Promise<DashboardSubscriptionAccount> {
  return requestJson<DashboardSubscriptionAccount>(`/subscription-accounts/${encodeURIComponent(accountId)}/test`, {
    method: 'POST',
  });
}

export function signInSubscriptionAccount(
  accountId: string,
  payload: { actor: string; methodId?: string },
): Promise<{ providerAuthentication: unknown; account: DashboardSubscriptionAccount }> {
  return requestJson<{ providerAuthentication: unknown; account: DashboardSubscriptionAccount }>(
    `/subscription-accounts/${encodeURIComponent(accountId)}/sign-in`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
}

export function disconnectSubscriptionAccount(
  accountId: string,
  payload: { actor: string; reason?: string },
): Promise<DashboardSubscriptionAccount> {
  return requestJson<DashboardSubscriptionAccount>(`/subscription-accounts/${encodeURIComponent(accountId)}/disconnect`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function readDecisionTable(projectKey?:string): Promise<DashboardDecisionTable> {
  return requestJson<DashboardDecisionTable>(`/agent-assignment-decision-table${projectKey?`?projectKey=${encodeURIComponent(projectKey)}`:''}`);
}

export async function readModelCatalog(): Promise<DashboardModelCatalogEntry[]> {
  const result = await requestJson<{ models: DashboardModelCatalogEntry[] }>('/agent-assignment-models');
  return result.models;
}

export function readEffectiveAssignments(projectKey?: string): Promise<DashboardEffectiveAssignmentsResponse> {
  const query = projectKey ? `?projectKey=${encodeURIComponent(projectKey)}` : '';
  return requestJson<DashboardEffectiveAssignmentsResponse>(`/agent-assignments/effective${query}`);
}

export interface PreviewAssignmentsPayload {
  scopeType?: 'global' | 'project';
  projectKey?: string;
  project?: {
    confidential?: boolean;
    permittedProviders?: string[];
  };
  overrides?: Partial<Record<DashboardAssignmentRole, DashboardRoleSelection | null>>;
  implementerActualProvider?: string;
}

export function previewAssignments(payload: PreviewAssignmentsPayload): Promise<DashboardEffectiveAssignmentsResponse> {
  return requestJson<DashboardEffectiveAssignmentsResponse>('/agent-assignments/preview', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function listAssignmentChanges(filters?: {
  scopeType?: 'global' | 'project';
  projectKey?: string;
}): Promise<DashboardAssignmentChange[]> {
  const params = new URLSearchParams();
  if (filters?.scopeType) params.set('scopeType', filters.scopeType);
  if (filters?.projectKey) params.set('projectKey', filters.projectKey);
  const query = params.toString() ? `?${params.toString()}` : '';
  const result = await requestJson<{ changes: DashboardAssignmentChange[] }>(`/agent-assignment-changes${query}`);
  return result.changes;
}

export interface CreateAssignmentChangePayload {
  actor: string;
  scopeType: 'global' | 'project';
  projectKey?: string;
  project?: {
    confidential?: boolean;
    permittedProviders?: string[];
  };
  assignments: Partial<Record<DashboardAssignmentRole, DashboardRoleSelection | null>>;
  pullRequest: {
    url: string;
    number: number;
    title?: string;
  };
  summary?: string;
}

export function createAssignmentChange(payload: CreateAssignmentChangePayload): Promise<DashboardAssignmentChange> {
  return requestJson<DashboardAssignmentChange>('/agent-assignment-changes', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

function reviewConsentUrl(projectKey: string): string {
  return `/agent-assignments/review-consent/${encodeURIComponent(projectKey)}`;
}

export function readReviewConsent(projectKey: string): Promise<DashboardReviewConsentState> {
  return requestJson<DashboardReviewConsentState>(reviewConsentUrl(projectKey));
}

export function grantReviewConsent(projectKey: string): Promise<DashboardReviewConsentState> {
  return requestJson<DashboardReviewConsentState>(reviewConsentUrl(projectKey), { method: 'POST' });
}

export function revokeReviewConsent(projectKey: string): Promise<DashboardReviewConsentState> {
  return requestJson<DashboardReviewConsentState>(reviewConsentUrl(projectKey), { method: 'DELETE' });
}

export type {FallbackSettings,FallbackMode,FallbackCandidateSetting} from '../../src/provider-fallback-policy';
import type {FallbackSettings} from '../../src/provider-fallback-policy';
export function readFallbackSettings():Promise<FallbackSettings>{return requestJson('/api/dashboard/provider-fallback-settings');}
export function saveFallbackSettings(settings:FallbackSettings):Promise<FallbackSettings>{return requestJson('/api/dashboard/provider-fallback-settings',{method:'PUT',body:JSON.stringify({expectedRevision:settings.revision,mode:settings.mode,candidates:settings.candidates})});}

export function changeSubscriptionGrant(accountId:string,mode:DashboardSubscriptionGrantMode,projectKeys:string[],expectedRevision:string){
  return requestJson<DashboardSubscriptionAccount>(`/subscription-accounts/${encodeURIComponent(accountId)}/grant`,{method:'POST',body:JSON.stringify({mode,projectKeys,expectedRevision})});
}
export interface SubscriptionUsage {recordedCalls:string;unfinishedCalls:string;reportedInputTokens:string;reportedOutputTokens:string;recordedCostMicros:string;callsMissingUsage:string}
export function subscriptionUsage(accountId:string){return requestJson<SubscriptionUsage>(`/subscription-accounts/${encodeURIComponent(accountId)}/consumption`);}
export interface ProjectSubscriptionStatus {accountId:string;provider:DashboardAgentProvider;connectionState:string;validationStatus:string}
export interface ProjectSubscriptionPriority {accountIds:string[];revision:string|null}
export function projectSubscriptionStatus(projectKey:string){return requestJson<{accounts:ProjectSubscriptionStatus[];priority:ProjectSubscriptionPriority}>(`/subscription-accounts/projects/${encodeURIComponent(projectKey)}/status`);}
export function changeProjectSubscriptionPriority(projectKey:string,accountIds:string[],expectedRevision:string|null){return requestJson<ProjectSubscriptionPriority>(`/subscription-accounts/projects/${encodeURIComponent(projectKey)}/priority`,{method:'POST',body:JSON.stringify({accountIds,expectedRevision})});}
