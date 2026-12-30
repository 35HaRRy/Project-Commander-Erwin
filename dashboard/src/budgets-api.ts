import type { DashboardBudgetsQuotas } from '../../src/dashboard-budgets-contract';
import type { WeeklyPaceDecision } from '../../src/provider-capacity';
import { getCsrfToken } from './auth-api';

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: 'same-origin', ...init });
  const body = await response.json().catch(() => ({ message: response.statusText }));
  if (!response.ok) {
    throw Object.assign(new Error(typeof body?.message === 'string' ? body.message : `Request failed (${response.status})`), { status: response.status });
  }
  return body as T;
}

export function readBudgetsQuotas(project?: string): Promise<DashboardBudgetsQuotas> {
  const query = project ? `?project=${encodeURIComponent(project)}` : '';
  return fetchJson<DashboardBudgetsQuotas>(`/api/dashboard/budgets${query}`);
}

export async function submitPaceDecision(
  payload: { provider: string; decision: WeeklyPaceDecision; actor: string; reason?: string },
): Promise<{ status: string; provider: { provider: string; activePaceDecision: WeeklyPaceDecision | null } }> {
  const csrfToken = await getCsrfToken();
  return fetchJson('/api/dashboard/budgets/pace-decision', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
    },
    body: JSON.stringify(payload),
  });
}
