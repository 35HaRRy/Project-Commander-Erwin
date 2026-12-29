import type { RunKey } from './contracts';
import { jiraKeyPattern, jiraSchedulerStatus } from './jira-webhook';
import type { JiraPriority, JiraTaskStatus, SchedulerTask } from './task-scheduler';
import type { TaskSchedulerStore } from './task-scheduler-store';

export interface ObservedJiraBlockerStatus {
  jiraKey: string;
  status: JiraTaskStatus;
}

export interface JiraIssueSchedulingMetadata {
  projectKey: string;
  priority: JiraPriority;
  readyAt: string;
  blockedBy: string[];
  blockerStatuses: ObservedJiraBlockerStatus[];
}

export interface EnqueueJiraRunInput extends RunKey {
  projectKey?: string;
  priority?: string;
  readyAt?: string;
  blockedBy?: string[];
  blockerStatuses?: ObservedJiraBlockerStatus[];
  actor?: string;
  occurredAt?: Date;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeJiraPriorityName(raw: unknown): JiraPriority {
  if (typeof raw !== 'string') return 'medium';
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'highest' || normalized === 'critical' || normalized === 'blocker' || normalized === 'p0') return 'highest';
  if (normalized === 'high' || normalized === 'p1') return 'high';
  if (normalized === 'medium' || normalized === 'normal' || normalized === 'p2') return 'medium';
  if (normalized === 'low' || normalized === 'p3') return 'low';
  if (normalized === 'lowest' || normalized === 'trivial' || normalized === 'minor' || normalized === 'p4') return 'lowest';
  return 'medium';
}

function parseIsoTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function extractJiraIssueScheduling(
  issue: { key?: unknown; fields?: Record<string, unknown> } | undefined,
  options: { occurredAt?: Date; now?: Date } = {},
): JiraIssueSchedulingMetadata {
  const jiraKey = typeof issue?.key === 'string' ? issue.key : '';
  const fields = isObject(issue?.fields) ? issue.fields : {};
  const projectField = isObject(fields.project) && typeof fields.project.key === 'string'
    ? fields.project.key.trim().toUpperCase()
    : '';
  const projectKey = /^[A-Z][A-Z0-9_]+$/.test(projectField)
    ? projectField
    : jiraKey.split('-')[0] || 'UNKNOWN';
  const priorityField = isObject(fields.priority) ? fields.priority.name : fields.priority;
  const priority = normalizeJiraPriorityName(priorityField);
  const readyAt = parseIsoTimestamp(fields.updated)
    ?? parseIsoTimestamp(fields.created)
    ?? (options.occurredAt && Number.isFinite(options.occurredAt.getTime()) ? options.occurredAt.toISOString() : null)
    ?? (options.now ?? new Date()).toISOString();

  const blockedBySet = new Set<string>();
  const blockerStatusMap = new Map<string, JiraTaskStatus>();
  if (Array.isArray(fields.issuelinks)) {
    for (const rawLink of fields.issuelinks) {
      if (!isObject(rawLink)) continue;
      const type = isObject(rawLink.type) ? rawLink.type : {};
      const inward = typeof type.inward === 'string' ? type.inward : '';
      const typeName = typeof type.name === 'string' ? type.name : '';
      const isBlockingType = /blocked\s+by/i.test(inward) || /^blocks$/i.test(typeName.trim());
      if (!isBlockingType) continue;
      const inwardIssue = isObject(rawLink.inwardIssue) ? rawLink.inwardIssue : null;
      const blockerKey = inwardIssue && typeof inwardIssue.key === 'string' ? inwardIssue.key.trim() : '';
      if (!blockerKey || blockerKey === jiraKey || !jiraKeyPattern.test(blockerKey)) continue;
      blockedBySet.add(blockerKey);
      const blockerFields = inwardIssue && isObject(inwardIssue.fields) ? inwardIssue.fields : null;
      const status = blockerFields ? jiraSchedulerStatus(blockerFields.status) : null;
      if (status) blockerStatusMap.set(blockerKey, status);
    }
  }

  return {
    projectKey,
    priority,
    readyAt,
    blockedBy: [...blockedBySet],
    blockerStatuses: [...blockerStatusMap.entries()].map(([key, status]) => ({ jiraKey: key, status })),
  };
}

export async function enqueueJiraRun(
  store: TaskSchedulerStore,
  input: EnqueueJiraRunInput,
): Promise<{ task: SchedulerTask; created: boolean }> {
  const projectKey = input.projectKey?.trim().toUpperCase() || input.jiraKey.split('-')[0];
  const priority = normalizeJiraPriorityName(input.priority);
  const readyAt = parseIsoTimestamp(input.readyAt) ?? (input.occurredAt ?? new Date()).toISOString();
  const actor = input.actor ?? 'jira-intake';
  for (const blocker of input.blockerStatuses ?? []) {
    await store.recordJiraBlocker(blocker.jiraKey, blocker.status, actor, input.occurredAt);
  }
  return store.enqueue({
    jiraKey: input.jiraKey,
    run: input.run,
    projectKey,
    priority,
    readyAt,
    blockedBy: input.blockedBy ?? [],
    plannedFiles: [],
    payload: {
      dispatch: {
        type: 'jira',
        input: { jiraKey: input.jiraKey, run: input.run },
      },
    },
  });
}
