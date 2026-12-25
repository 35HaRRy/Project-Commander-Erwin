import type { DashboardQueue, DashboardTaskDetail, DashboardAction } from '../../src/dashboard-ui-contract';

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok && body.status !== 'unauthorized') {
    throw new Error(typeof body.message === 'string' ? body.message : `Request failed with HTTP ${response.status}`);
  }
  return body as T;
}

export function readQueue(project?: string): Promise<DashboardQueue> {
  const query = project ? `?project=${encodeURIComponent(project)}` : '';
  return fetchJson<DashboardQueue>(`/api/dashboard/queue${query}`);
}

export function readTask(jiraKey: string, run: number): Promise<DashboardTaskDetail> {
  return fetchJson<DashboardTaskDetail>(`/api/dashboard/tasks/${encodeURIComponent(jiraKey)}/${run}`);
}

export function readConfig(): Promise<{ supervisor: string | null; decisionToken: string | null }> {
  return fetchJson<{ supervisor: string | null; decisionToken: string | null }>('/api/dashboard/config');
}

let decisionTokenPromise: Promise<string | null> | null = null;

function readDecisionToken(): Promise<string | null> {
  decisionTokenPromise ??= readConfig().then((config) => config.decisionToken);
  return decisionTokenPromise;
}

export interface DecisionSubmission {
  jiraKey: string;
  run: number;
  executionId: string;
  gate: string;
  revision: string;
  decisionRound: number;
  actor: string;
  action: DashboardAction;
  reason?: string;
}

export interface DecisionOutcome {
  status: 'accepted' | 'duplicate' | 'stale' | 'invalid' | 'unauthorized';
  current?: { actor: string; action: string; reason?: string; decidedAt: string } | null;
}

export async function submitDecision(input: DecisionSubmission): Promise<DecisionOutcome> {
  const decisionToken = await readDecisionToken();
  return fetchJson<DecisionOutcome>('/api/dashboard/decisions', {
    method: 'POST',
    headers: decisionToken ? { 'x-dashboard-token': decisionToken } : {},
    body: JSON.stringify(input),
  });
}
