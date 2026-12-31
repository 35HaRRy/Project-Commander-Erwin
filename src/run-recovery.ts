import { steps, type RunIdentity, type RunKey, type Step } from './contracts';
import { descriptionToText, normalizedDescription } from './jira-task-input';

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

export const budgetHoldActions = ['increase-25', 'custom', 'remind', 'wait-reset'] as const;
export type BudgetHoldAction = (typeof budgetHoldActions)[number];
export interface BudgetHold {
  scope: 'task' | 'step' | 'project' | 'global';
  ceilingMicros: number;
  maxIncreaseMicros?: number;
  remainingMicros?: number;
  requiredIncreaseMicros: number | null;
  resetAt: string | null;
}
export function budgetHoldActionOptions(hold: BudgetHold) {
  return {
    increase25Micros: hold.scope === 'task' ? Math.ceil(hold.ceilingMicros / 4) : null,
    resetEnabled: (hold.scope === 'project' || hold.scope === 'global') && hold.resetAt !== null,
  };
}
export function validateBudgetHoldCommand(hold: BudgetHold, command: Pick<RecoveryCommandInput, 'command' | 'budgetAction' | 'extraBudgetMicros'>): {error?: string; increaseMicros?: number} {
  if (command.budgetAction !== undefined && !budgetHoldActions.includes(command.budgetAction)) return {error: 'Invalid budget action'};
  if (command.command !== 'continue') return command.budgetAction ? {error: 'Budget action requires Continue'} : {};
  const options = budgetHoldActionOptions(hold);
  if (command.budgetAction === 'remind') return {};
  if (command.budgetAction === 'wait-reset') return options.resetEnabled ? {} : {error: 'Fixed Task and step budgets do not reset'};
  if (hold.scope !== 'task') return {error: 'Only a Task ceiling can be increased by this action'};
  const amount = command.budgetAction === 'increase-25' ? options.increase25Micros
    : command.budgetAction === undefined ? command.extraBudgetMicros ?? hold.requiredIncreaseMicros : command.extraBudgetMicros;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0 || amount > 1_000_000_000_000_000) return {error: 'Approve an explicit positive Task-only amount'};
  if (hold.maxIncreaseMicros !== undefined && amount > hold.maxIncreaseMicros) return {error: 'Task-only increase would exceed a parent ceiling'};
  return {increaseMicros: amount};
}

export interface RunCheckpointSummary {
  checkpointId: string;
  kind: CheckpointKind;
  stepNumber: number;
  step: Step;
  detail: string;
  requiredBudgetIncreaseMicros: number | null;
  budgetHold?: BudgetHold;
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
  budgetAction?: BudgetHoldAction;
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
  const budgetNote = !checkpoint.budgetHold && checkpoint.kind === 'budget-block' && checkpoint.requiredBudgetIncreaseMicros !== null
    ? ` Continuing explicitly approves an extra budget of ${checkpoint.requiredBudgetIncreaseMicros} micro-USD.`
    : '';
  const prefix = reminder > 0 ? `Reminder #${reminder}: ` : '';
  const hold = checkpoint.budgetHold;
  const options = hold ? budgetHoldActionOptions(hold) : null;
  const resetNote = hold ? options?.resetEnabled
    ? ` Next renewable reset (estimated UTC): ${hold.resetAt}.`
    : ' Fixed Task and step budgets do not reset.' : '';
  const text = `${prefix}${run.jiraKey} Run ${run.run} is waiting at ${checkpoint.step} (${checkpoint.kind}): ${checkpoint.detail}.${budgetNote}${resetNote}`;
  const budgetElements = hold ? [
    ...(options?.increase25Micros !== null && options?.increase25Micros !== undefined
      ? [{label: `Increase by 25% (+${options.increase25Micros} µUSD)`, action: 'increase-25'}, {label: 'Custom amount', action: 'custom'}] : []),
    {label: 'Remind in 15 mins', action: 'remind'},
    ...(options?.resetEnabled ? [{label: 'Wait for limit reset', action: 'wait-reset'}] : []),
    {label: 'Replan within remaining budget', action: 'restart-from-plan'},
    {label: 'Cancel Task', action: 'cancel'},
  ] : null;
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
          elements: budgetElements ? budgetElements.map(({label, action}) => ({
            type: 'button', text: plain(label), action_id: recoveryActionPrefix + action, value: JSON.stringify(binding),
          })) : recoveryCommands.map((command) => ({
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
  const raw = typeof value === 'string' ? value : descriptionToText(value);
  return normalizedDescription(raw);
}

export function isMeaningfulDescriptionChange(fromValue: unknown, toValue: unknown): boolean {
  return normalizeDescriptionForScopeComparison(fromValue) !== normalizeDescriptionForScopeComparison(toValue);
}

export const defaultRecoveryFirstReminderMs = 24 * 60 * 60 * 1000;
export const defaultRecoveryRepeatReminderMs = 7 * 24 * 60 * 60 * 1000;

/** Manual budget reminders augment, rather than replace, the ordinary checkpoint reminder cadence. */
export async function waitForBudgetHoldResolution(options: {
  now: () => number;
  isResolved: () => boolean;
  manualReminderAt: () => number | null;
  clearManualReminder: () => void;
  waitForChange: (manualAt: number | null, waitMs?: number) => Promise<boolean>;
  onReminder: (reminderNumber: number) => Promise<void>;
  periodic: boolean;
  firstReminderMs?: number;
  repeatReminderMs?: number;
}): Promise<void> {
  let periodicAt = options.periodic ? options.now() + (options.firstReminderMs ?? defaultRecoveryFirstReminderMs) : null;
  let reminder = 0;
  while (!options.isResolved()) {
    const requested = options.manualReminderAt();
    const deadlines = [requested, periodicAt].filter((value): value is number => value !== null);
    const deadline = deadlines.length ? Math.min(...deadlines) : null;
    if (deadline === null) {
      await options.waitForChange(requested);
      continue;
    }
    if (await options.waitForChange(requested, Math.max(1, deadline - options.now()))) continue;
    if (options.isResolved()) return;
    const now = options.now();
    const manualDue = requested !== null && options.manualReminderAt() === requested && requested <= now;
    const periodicDue = periodicAt !== null && periodicAt <= now;
    if (manualDue) options.clearManualReminder();
    if (periodicDue) periodicAt = now + (options.repeatReminderMs ?? defaultRecoveryRepeatReminderMs);
    if (manualDue || periodicDue) await options.onReminder(++reminder);
  }
}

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
