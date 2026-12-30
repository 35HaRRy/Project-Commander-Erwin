import type { DashboardProjectHealth } from '../../src/dashboard-health-contract';

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(typeof body.message === 'string' ? body.message : `Request failed with HTTP ${response.status}`), { status: response.status });
  }
  return body as T;
}

export function readProjectHealth(project?: string): Promise<DashboardProjectHealth> {
  const query = project ? `?project=${encodeURIComponent(project)}` : '';
  return fetchJson<DashboardProjectHealth>(`/api/dashboard/health${query}`);
}
