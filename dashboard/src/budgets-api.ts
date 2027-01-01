import type { RunCheckpoint, RecoveryCommandInput, RecoveryCommandResult } from '../../src/run-recovery';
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


function recoveryPath(jiraKey: string, run: number) {
  return `/runs/${encodeURIComponent(jiraKey)}/${run}/recovery`;
}

export async function readBudgetHold(jiraKey: string, run: number): Promise<RunCheckpoint | null> {
  const snapshot = await fetchJson<{checkpoints: RunCheckpoint[]}>(recoveryPath(jiraKey, run));
  const latest = snapshot.checkpoints.at(-1);
  return latest?.status === 'waiting' && latest.kind === 'budget-block'
    && (latest.budgetHold || latest.requiredBudgetIncreaseMicros !== null) ? latest : null;
}

export async function submitBudgetHold(checkpoint: RunCheckpoint, command: Pick<RecoveryCommandInput, 'command' | 'budgetAction' | 'extraBudgetMicros' | 'actor'>): Promise<RecoveryCommandResult> {
  const token = await getCsrfToken();
  if (!token) throw new Error('Verified operator session is required.');
  return fetchJson(recoveryPath(checkpoint.jiraKey, checkpoint.run), {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-csrf-token': token},
    body: JSON.stringify({...command, checkpointId: checkpoint.checkpointId, executionId: checkpoint.executionId, commandId: crypto.randomUUID()}),
  });
}
