import { steps, type RunIdentity, type RunKey, type Step } from './contracts';
import { descriptionToText } from './jira-task-input';

export const recoveryCommands = ['continue', 'restart-from-plan', 'cancel'] as const;
export type RecoveryCommand = (typeof recoveryCommands)[number];

export const recoveryChannels = ['slack', 'jira', 'api'] as const;
export type RecoveryChannel = (typeof recoveryChannels)[number];

export const checkpointKinds = ['budget-block', 'failed-step', 'blocked-step'] as const;
export type CheckpointKind = (typeof checkpointKinds)[number];

export const recoveryUpdateName = 'submitRecoveryCommand';
export const jiraEditSignalName = 'jiraEdit';
export const recoveryActionPrefix = 'recovery:';

export const jiraRecoveryLabels: Record<RecoveryCommand, string> = {
  continue: 'erwin:continue',
  'restart-from-plan': 'erwin:restart-from-plan',
  cancel: 'erwin:cancel',
};

const recoveryLabelPriority: RecoveryCommand[] = ['cancel', 'restart-from-plan', 'continue'];
const stepSet = new Set<string>(steps);
const jiraKeyPattern = /^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$/;
const uuidPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const checkpointIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/;

export interface RunCheckpointSummary {
  checkpointId: string;
  kind: CheckpointKind;
  stepNumber: number;
  step: Step;
  detail: string;
  requiredBudgetIncreaseMicros: number | null;
}

export interface RunCheckpoint extends RunCheckpointSummary {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  status: 'waiting' | 'resolved';
  resolvedCommand: RecoveryCommand | null;
  resolvedBy: string | null;
  resolvedChannel: RecoveryChannel | null;
  resolvedAt: string | null;
  createdAt: string;
}

export interface RecoveryBinding extends RunKey {
  executionId: string;
  checkpointId: string;
  step: Step;
}

export interface RecoveryNotification {
  run: RunIdentity;
  checkpoint: RunCheckpointSummary;
  supervisor: string;
  reminder?: number;
}

export interface RecoveryCommandInput extends RunKey {
  executionId?: string;
  checkpointId?: string;
  command: RecoveryCommand;
  actor: string;
  channel: RecoveryChannel;
  commandId: string;
  extraBudgetMicros?: number;
  reason?: string;
}

export interface RecoveryCommandResult {
  status: 'accepted' | 'duplicate' | 'stale' | 'unauthorized' | 'invalid' | 'not-found';
  command: RecoveryCommand;
  checkpoint: RunCheckpoint | null;
  budgetDecisionId?: string | null;
  detail: string;
}

export interface JiraEditSignal {
  kind: 'description-changed';
  eventId: string;
  description: string;
  descriptionSha256: string;
  actor: string;
  occurredAt: string;
}

export function isRecoveryCommand(value: unknown): value is RecoveryCommand {
  return typeof value === 'string' && (recoveryCommands as readonly string[]).includes(value);
}

export function parseJiraRecoveryLabel(
  labels: readonly string[],
  previousLabels?: readonly string[],
): RecoveryCommand | null {
  const previous = previousLabels
    ? new Set(previousLabels.map((label) => label.trim().toLowerCase()))
    : null;
  const active = new Set(
    labels
      .map((label) => label.trim().toLowerCase())
      .filter((label) => !previous || !previous.has(label)),
  );
  for (const command of recoveryLabelPriority) {
    if (active.has(jiraRecoveryLabels[command])) return command;
  }
  return null;
}

export function parseRecoveryBinding(value: unknown): RecoveryBinding | null {
  if (typeof value !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const candidate = parsed as Partial<RecoveryBinding>;
  if (typeof candidate.jiraKey !== 'string' || !jiraKeyPattern.test(candidate.jiraKey)
    || typeof candidate.run !== 'number' || !Number.isInteger(candidate.run)
    || candidate.run < 1 || candidate.run > 2_147_483_647
    || typeof candidate.executionId !== 'string' || !uuidPattern.test(candidate.executionId)
    || typeof candidate.checkpointId !== 'string' || !checkpointIdPattern.test(candidate.checkpointId)
    || typeof candidate.step !== 'string' || !stepSet.has(candidate.step)) {
    return null;
  }
  return {
    jiraKey: candidate.jiraKey,
    run: candidate.run,
    executionId: candidate.executionId,
    checkpointId: candidate.checkpointId,
    step: candidate.step as Step,
  };
}

export function budgetApprovalDecisionId(jiraKey: string, run: number, checkpointId: string): string {
  return `recovery-budget:${jiraKey}:${run}:${checkpointId}`;
}

export function recoveryCommandLabel(command: RecoveryCommand, kind?: CheckpointKind): string {
  switch (command) {
    case 'continue':
      return kind === 'budget-block' ? 'Approve extra budget & Continue' : 'Continue from step';
    case 'restart-from-plan':
      return 'Restart from plan';
    case 'cancel':
      return 'Cancel Run';
  }
}

export function formatRecoveryResultText(result: RecoveryCommandResult): string {
  if (result.status === 'unauthorized') return 'Only the authorized supervisor can issue recovery commands.';
  switch (result.status) {
    case 'accepted':
      return `Recovery command accepted (${result.command}). ${result.detail}`;
    case 'duplicate':
      return `Recovery command already applied (${result.command}). ${result.detail}`;
    case 'stale':
      return `This recovery command is stale. ${result.detail}`;
    case 'invalid':
      return `Invalid recovery command. ${result.detail}`;
    case 'not-found':
      return `No active Run or recovery checkpoint found. ${result.detail}`;
  }
}

function plain(text: string) {
  return { type: 'plain_text', text };
}

export function buildRecoverySlackMessage({ run, checkpoint, supervisor, reminder = 0 }: RecoveryNotification) {
  const binding: RecoveryBinding = {
    jiraKey: run.jiraKey,
    run: run.run,
    executionId: run.executionId,
    checkpointId: checkpoint.checkpointId,
    step: checkpoint.step,
  };
  const budgetNote = checkpoint.kind === 'budget-block' && checkpoint.requiredBudgetIncreaseMicros !== null
    ? ` Continuing explicitly approves an extra budget of ${checkpoint.requiredBudgetIncreaseMicros} micro-USD.`
    : '';
  const prefix = reminder > 0 ? `Reminder #${reminder}: ` : '';
  const text = `${prefix}${run.jiraKey} Run ${run.run} is waiting at ${checkpoint.step} (${checkpoint.kind}): ${checkpoint.detail}.${budgetNote}`;
  return {
    recipient: supervisor,
    message: {
      text,
      mrkdwn: false,
      unfurl_links: false,
      unfurl_media: false,
      blocks: [
        { type: 'section', text: plain(text.slice(0, 2_500)) },
        {
          type: 'actions',
          elements: recoveryCommands.map((command) => ({
            type: 'button',
            text: plain(recoveryCommandLabel(command, checkpoint.kind)),
            action_id: recoveryActionPrefix + command,
            value: JSON.stringify(binding),
          })),
        },
      ],
    },
  };
}

export function normalizeDescriptionForScopeComparison(value: unknown): string {
  const raw = typeof value === 'string' ? value : (descriptionToText(value) ?? '');
  const lines = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line
      .trim()
      .replace(/^#{1,6}\s+/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+[.)]\s+/, '')
      .replace(/^>\s*/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$|[.,;:!?])/g, '$1$2')
      .replace(/(^|\s)_([^_\n]+)_(?=\s|$|[.,;:!?])/g, '$1$2')
      .replace(/`([^`\n]+)`/g, '$1')
      .replace(/[ \t]+/g, ' ')
      .trim())
    .filter((line) => line.length > 0 && !/^[-*_]{3,}$/.test(line));
  return lines.join('\n');
}

export function isMeaningfulDescriptionChange(fromValue: unknown, toValue: unknown): boolean {
  return normalizeDescriptionForScopeComparison(fromValue) !== normalizeDescriptionForScopeComparison(toValue);
}

export const defaultRecoveryFirstReminderMs = 24 * 60 * 60 * 1000;
export const defaultRecoveryRepeatReminderMs = 7 * 24 * 60 * 60 * 1000;

export async function waitForRecoveryResolution(options: {
  isResolved: () => boolean;
  wait: (ms: number) => Promise<boolean>;
  onReminder: (reminderNumber: number) => Promise<void>;
  firstReminderMs?: number;
  repeatReminderMs?: number;
}): Promise<void> {
  const firstReminderMs = options.firstReminderMs ?? defaultRecoveryFirstReminderMs;
  const repeatReminderMs = options.repeatReminderMs ?? defaultRecoveryRepeatReminderMs;
  let reminderNumber = 0;

  while (!options.isResolved()) {
    const delayMs = reminderNumber === 0 ? firstReminderMs : repeatReminderMs;
    const resolved = await options.wait(delayMs);
    if (resolved || options.isResolved()) return;
    reminderNumber += 1;
    await options.onReminder(reminderNumber);
  }
}
