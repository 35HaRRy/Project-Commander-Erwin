import type { DashboardQueue, DashboardTaskDetail, DashboardAction } from '../../src/dashboard-ui-contract';
import { currentCsrfBinding, getCsrfToken, refreshSameSessionCsrf } from './auth-api';

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok && !(init?.method === 'POST' && body.status === 'unauthorized')) {
    throw Object.assign(new Error(typeof body.message === 'string' ? body.message : `Request failed with HTTP ${response.status}`), { status: response.status, code: typeof body.code === 'string' ? body.code : null });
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
  return fetchJson<{ supervisor: string | null; decisionToken: string | null }>('/api/dashboard/config', { cache: 'no-store' });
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
  const binding = currentCsrfBinding(csrfToken);
  // Freeze payload before the first dispatch: the retry is the exact same
  // execution, gate, revision, action and reason, never a new decision.
  const body = JSON.stringify(input);
  const send = async (token: string | null) => {
    const outcome = await fetchJson<DecisionOutcome>('/api/dashboard/decisions', {
      method: 'POST',
      headers: token ? { 'x-csrf-token': token } : {},
      body,
    });
    if (!outcome || !['accepted', 'duplicate', 'stale', 'invalid', 'unauthorized'].includes(outcome.status)) {
      throw new Error('Decision response was incomplete. Load the current state before submitting again.');
    }
    return outcome;
  };
  try {
    return await send(csrfToken);
  } catch (error) {
    const failure = error as { status?: number; code?: string };
    if (failure.status !== 403 || failure.code !== 'STALE_CSRF') throw error;
    const refreshed = await refreshSameSessionCsrf(binding);
    if (!refreshed || refreshed === csrfToken) throw new Error('Session could not be refreshed safely. Sign in or load the current state before submitting again.');
    // Exactly one retry. Any second failure (including STALE_CSRF) surfaces.
    return send(refreshed);
  }
}
