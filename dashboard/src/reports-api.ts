import type { DashboardReportsPayload } from '../../src/dashboard-reports-contract';
import type { ReportOutcome } from '../../src/task-pr-report';

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = await response.json().catch(() => ({ message: response.statusText }));
  if (!response.ok) {
    throw Object.assign(new Error(typeof body?.message === 'string' ? body.message : `Request failed (${response.status})`), { status: response.status });
  }
  return body as T;
}

export function readDashboardReports(params: {
  project?: string;
  month?: string;
  outcome?: ReportOutcome;
} = {}): Promise<DashboardReportsPayload> {
  const search = new URLSearchParams();
  if (params.project) search.set('project', params.project);
  if (params.month) search.set('month', params.month);
  if (params.outcome) search.set('outcome', params.outcome);
  const suffix = search.toString() ? `?${search.toString()}` : '';
  return fetchJson<DashboardReportsPayload>(`/api/dashboard/reports${suffix}`);
}
