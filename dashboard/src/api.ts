import type { DashboardQueue, DashboardTaskDetail, DashboardAction } from '../../src/dashboard-ui-contract';
import { getCsrfToken } from './auth-api';

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok && !(init?.method === 'POST' && body.status === 'unauthorized')) {
    throw Object.assign(new Error(typeof body.message === 'string' ? body.message : `Request failed with HTTP ${response.status}`), { status: response.status });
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
  const csrfToken = await getCsrfToken();
  return fetchJson<DecisionOutcome>('/api/dashboard/decisions', {
    method: 'POST',
    headers: csrfToken ? { 'x-csrf-token': csrfToken } : {},
    body: JSON.stringify(input),
  });
}
