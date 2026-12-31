import type {
  ControlAction,
  ControlHold,
  ControlHoldEvent,
  ControlScope,
  EffectiveProjectControlState,
  PausedRunRecord,
  QueuedIntakeTask,
  ResumeChoice,
} from '../../src/emergency-controls';
import { getCsrfToken } from './auth-api';

export interface EmergencyControlsStatusPayload {
  globalHold: ControlHold | null;
  projectHolds: ControlHold[];
  effectiveProjects: EffectiveProjectControlState[];
  pausedRuns: PausedRunRecord[];
  queuedTasks: QueuedIntakeTask[];
  recentEvents: ControlHoldEvent[];
}

export interface ScopedControlActionInput {
  scope: ControlScope;
  projectKey?: string;
  actor: string;
  confirmation: string;
  reason?: string;
}

export interface ResumeControlActionInput extends ScopedControlActionInput {
  defaultChoice: ResumeChoice;
  taskChoices?: Record<string, ResumeChoice>;
  maxAdmitBatch?: number;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(typeof body.message === 'string' ? body.message : `Request failed with HTTP ${response.status}`), { status: response.status });
  }
  return body as T;
}

async function postWithCsrf<T>(url: string, payload: unknown): Promise<T> {
  const csrfToken = await getCsrfToken();
  return fetchJson<T>(url, {
    method: 'POST',
    headers: csrfToken ? { 'x-csrf-token': csrfToken } : {},
    body: JSON.stringify(payload),
  });
}

export function readEmergencyControlsStatus(projectKey?: string): Promise<EmergencyControlsStatusPayload> {
  const query = projectKey ? `?projectKey=${encodeURIComponent(projectKey)}` : '';
  return fetchJson<EmergencyControlsStatusPayload>(`/api/emergency-controls/status${query}`);
}

export function submitEmergencyControlAction(
  action: Exclude<ControlAction, 'resume'>,
  input: ScopedControlActionInput,
): Promise<Record<string, unknown>> {
  return postWithCsrf<Record<string, unknown>>(`/api/emergency-controls/${action}`, input);
}

export function submitEmergencyResume(input: ResumeControlActionInput): Promise<Record<string, unknown>> {
  return postWithCsrf<Record<string, unknown>>('/api/emergency-controls/resume', input);
}

export function submitAdmitQueuedBatch(input: {
  scope: ControlScope;
  projectKey?: string;
  maxAdmitBatch?: number;
}): Promise<Record<string, unknown>> {
  return postWithCsrf<Record<string, unknown>>('/api/emergency-controls/admit-queued', input);
}
