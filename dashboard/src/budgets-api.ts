import type { DashboardBudgetsQuotas } from '../../src/dashboard-budgets-contract';
import type { WeeklyPaceDecision } from '../../src/provider-capacity';

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = await response.json().catch(() => ({ message: response.statusText }));
  if (!response.ok) {
    throw new Error(typeof body?.message === 'string' ? body.message : `Request failed (${response.status})`);
  }
  return body as T;
}

export function readBudgetsQuotas(project?: string): Promise<DashboardBudgetsQuotas> {
  const query = project ? `?project=${encodeURIComponent(project)}` : '';
  return fetchJson<DashboardBudgetsQuotas>(`/api/dashboard/budgets${query}`);
}

export function submitPaceDecision(
  payload: { provider: string; decision: WeeklyPaceDecision; actor: string; reason?: string },
  decisionToken?: string | null,
): Promise<{ status: string; provider: { provider: string; activePaceDecision: WeeklyPaceDecision | null } }> {
  return fetchJson('/api/dashboard/budgets/pace-decision', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(decisionToken ? { 'x-dashboard-token': decisionToken } : {}),
    },
    body: JSON.stringify(payload),
  });
}
