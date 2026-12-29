import { createHash } from 'node:crypto';
import { descriptionToText } from './jira-task-input';
import { jiraSchedulerStatus } from './jira-webhook';
import {
  isMeaningfulDescriptionChange,
  normalizeDescriptionForScopeComparison,
  parseJiraRecoveryLabel,
  type RecoveryCommand,
} from './run-recovery';

export { isMeaningfulDescriptionChange, normalizeDescriptionForScopeComparison };

export interface JiraWebhookChangelogItem {
  field?: unknown;
  fromString?: unknown;
  toString?: unknown;
}

export interface JiraWebhookPayload {
  webhookEvent?: unknown;
  timestamp?: unknown;
  user?: {
    accountId?: unknown;
    displayName?: unknown;
    emailAddress?: unknown;
  };
  issue?: {
    key?: unknown;
    fields?: Record<string, unknown>;
  };
  changelog?: {
    id?: unknown;
    items?: unknown;
  };
}

export interface ClassifiedJiraEdit {
  jiraKey: string;
  run: number | null;
  occurredAt: string;
  descriptionChanged: {
    eventId: string;
    description: string;
    descriptionSha256: string;
    actor: string;
  } | null;
  formattingOnlyDescriptionChange: {
    eventId: string;
    description: string;
    descriptionSha256: string;
    actor: string;
  } | null;
  cancelled: {
    eventId: string;
    actor: string;
    reason: string;
  } | null;
  reopened: {
    eventId: string;
    previousRun: number | null;
    fromStatus: string;
    toStatus: string;
    actor: string;
  } | null;
  recoveryCommand: {
    command: RecoveryCommand;
    commandId: string;
    actor: string;
  } | null;
}

const terminalStatuses = new Set(['done', 'cancelled', 'canceled', 'failed']);
const nonTerminalReopenTargets = new Set(['ready', 'in progress', 'to do', 'reopened', 'open', 'waiting']);

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function actorFromEvent(event: JiraWebhookPayload): string {
  const user = event.user;
  if (user && typeof user === 'object') {
    for (const candidate of [user.emailAddress, user.accountId, user.displayName]) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim().slice(0, 200);
    }
  }
  return 'jira-webhook';
}

function changelogId(event: JiraWebhookPayload): string | null {
  const id = event.changelog?.id;
  if (typeof id === 'string' && id.trim()) return id.trim().slice(0, 128);
  if (typeof id === 'number' && Number.isFinite(id)) return String(id);
  return null;
}

function splitLabelString(value: unknown): string[] {
  if (typeof value !== 'string' || !value.trim()) return [];
  return value.trim().split(/\s+/).filter(Boolean);
}

function issueLabels(fields: Record<string, unknown> | undefined): string[] {
  if (!fields || !Array.isArray(fields.labels)) return [];
  return fields.labels.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function parseRunField(fields: Record<string, unknown> | undefined, runField: string): number | null {
  const value = fields?.[runField];
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 2_147_483_647
    ? value
    : null;
}

function isCancelledStatusName(value: unknown): boolean {
  return typeof value === 'string' && /cancel/i.test(value);
}

export function classifyJiraEditEvent(event: JiraWebhookPayload, runField: string): ClassifiedJiraEdit {
  const jiraKey = typeof event.issue?.key === 'string' ? event.issue.key : '';
  const fields = event.issue?.fields;
  const run = parseRunField(fields, runField);
  const actor = actorFromEvent(event);
  const eventTime = typeof event.timestamp === 'number' && Number.isFinite(event.timestamp)
    ? new Date(event.timestamp).toISOString()
    : new Date().toISOString();
  const chgId = changelogId(event);
  const items = Array.isArray(event.changelog?.items) ? event.changelog.items : [];

  let descriptionChanged: ClassifiedJiraEdit['descriptionChanged'] = null;
  let formattingOnlyDescriptionChange: ClassifiedJiraEdit['formattingOnlyDescriptionChange'] = null;
  let cancelled: ClassifiedJiraEdit['cancelled'] = null;
  let reopened: ClassifiedJiraEdit['reopened'] = null;
  let recoveryCommand: ClassifiedJiraEdit['recoveryCommand'] = null;

  for (const item of items) {
    const field = typeof item.field === 'string' ? item.field.trim().toLowerCase() : '';
    const fromString = typeof item.fromString === 'string' ? item.fromString : '';
    const toString = typeof item.toString === 'string' ? item.toString : '';

    if (field === 'description' && fromString !== toString) {
      const description = typeof fields?.description === 'string'
        ? fields.description
        : (descriptionToText(fields?.description) ?? toString);
      const hash = sha256(description);
      const change = {
        eventId: chgId ?? `desc:${jiraKey}:${run ?? 0}:${hash.slice(0, 16)}`,
        description,
        descriptionSha256: hash,
        actor,
      };
      if (isMeaningfulDescriptionChange(fromString, description)) {
        descriptionChanged = change;
        formattingOnlyDescriptionChange = null;
      } else if (!descriptionChanged) {
        formattingOnlyDescriptionChange = change;
      }
    }

    if (field === 'status' && fromString.toLowerCase() !== toString.toLowerCase()) {
      const fromLower = fromString.trim().toLowerCase();
      const toLower = toString.trim().toLowerCase();
      if (isCancelledStatusName(toString)) {
        cancelled = {
          eventId: chgId ?? `cancel:${jiraKey}:${run ?? 0}:${eventTime}`,
          actor,
          reason: `Task status changed to ${toString} in Jira`,
        };
      } else if (terminalStatuses.has(fromLower) && (nonTerminalReopenTargets.has(toLower) || !terminalStatuses.has(toLower))) {
        reopened = {
          eventId: chgId ?? `reopen:${jiraKey}:${run ?? 0}:${fromLower}->${toLower}`,
          previousRun: run,
          fromStatus: fromString.trim(),
          toStatus: toString.trim(),
          actor,
        };
      }
    }

    if (field === 'labels') {
      const command = parseJiraRecoveryLabel(splitLabelString(toString), splitLabelString(fromString));
      if (command) {
        const key = chgId ?? `${jiraKey}:${run ?? 0}:${eventTime}`;
        recoveryCommand = {
          command,
          commandId: `jira-label:${key}:${command}`,
          actor,
        };
      }
    }
  }

  if (!cancelled && jiraSchedulerStatus(fields?.status) === 'cancelled') {
    cancelled = {
      eventId: chgId ?? `cancel:${jiraKey}:${run ?? 0}:status`,
      actor,
      reason: 'Task status is Cancelled in Jira',
    };
  }

  if (!recoveryCommand) {
    const labels = issueLabels(fields);
    const command = parseJiraRecoveryLabel(labels);
    if (command && items.length === 0) {
      const key = chgId ?? `${jiraKey}:${run ?? 0}:${command}`;
      recoveryCommand = {
        command,
        commandId: `jira-label:${key}:${command}`,
        actor,
      };
    }
  }

  return {
    jiraKey,
    run,
    occurredAt: eventTime,
    descriptionChanged,
    formattingOnlyDescriptionChange,
    cancelled,
    reopened,
    recoveryCommand,
  };
}
