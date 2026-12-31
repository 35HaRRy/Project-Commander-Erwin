import type { Pool } from 'pg';
import type { RunIdentity, SimulationBudget, Step } from './contracts';
import { pgBudgetStore } from './budget-store';
import { pgRunRecoveryStore, type RecoveryEventType } from './run-recovery-store';
import {
  budgetApprovalDecisionId,
  buildRecoverySlackMessage,
  type BudgetHold,
  type CheckpointKind,
  type RecoveryChannel,
  type RecoveryCommand,
  type RunCheckpoint,
} from './run-recovery';

export interface RecoverySlackConfig {
  url: string;
  token: string;
}

function defaultSlackConfig(): RecoverySlackConfig | undefined {
  const url = process.env.N8N_DECISION_URL;
  const token = process.env.N8N_DECISION_TOKEN;
  if (!url || !token) return undefined;
  const parsed = URL.parse(url);
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) return undefined;
  return { url: parsed.href, token };
}

export function createRunRecoveryActivities(
  pool: Pool,
  slackConfig: RecoverySlackConfig | undefined = defaultSlackConfig(),
  send = fetch,
) {
  const store = pgRunRecoveryStore(pool);
  const budgets = pgBudgetStore(pool);

  return {
    async openRecoveryCheckpoint(input: {
      run: RunIdentity;
      checkpointId: string;
      kind: CheckpointKind;
      stepNumber: number;
      step: Step;
      detail: string;
      requiredBudgetIncreaseMicros?: number | null;
      budgetHold?: BudgetHold;
      supervisor?: string;
    }): Promise<RunCheckpoint> {
      const { checkpoint, created } = await store.openCheckpoint({
        run: input.run,
        checkpointId: input.checkpointId,
        kind: input.kind,
        stepNumber: input.stepNumber,
        step: input.step,
        detail: input.detail,
        requiredBudgetIncreaseMicros: input.requiredBudgetIncreaseMicros ?? null,
        budgetHold: input.budgetHold,
      });

      if (created && slackConfig && input.supervisor) {
        const payload = buildRecoverySlackMessage({
          run: input.run,
          checkpoint: {
            checkpointId: checkpoint.checkpointId,
            kind: checkpoint.kind,
            stepNumber: checkpoint.stepNumber,
            step: checkpoint.step,
            detail: checkpoint.detail,
            requiredBudgetIncreaseMicros: checkpoint.requiredBudgetIncreaseMicros,
            budgetHold: checkpoint.budgetHold,
          },
          supervisor: input.supervisor,
        });
        const response = await send(slackConfig.url, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${slackConfig.token}`,
          },
          body: JSON.stringify(payload),
        });
        if (!response.ok) {
          throw new Error(`n8n Slack recovery delivery failed (HTTP ${response.status})`);
        }
      }

      return checkpoint;
    },

    async notifyRecoveryReminder(input: {
      run: RunIdentity;
      checkpoint: RunCheckpoint;
      supervisor?: string;
      reminder: number;
    }): Promise<void> {
      await store.recordEvent({
        jiraKey: input.run.jiraKey,
        run: input.run.run,
        eventType: 'recovery-reminder-sent',
        stepNumber: input.checkpoint.stepNumber,
        step: input.checkpoint.step,
        actor: 'lead-workflow',
        channel: 'workflow',
        detail: {
          checkpointId: input.checkpoint.checkpointId,
          kind: input.checkpoint.kind,
          reminder: input.reminder,
        },
      });
      if (!slackConfig || !input.supervisor) return;
      const payload = buildRecoverySlackMessage({
        run: input.run,
        checkpoint: {
          checkpointId: input.checkpoint.checkpointId,
          kind: input.checkpoint.kind,
          stepNumber: input.checkpoint.stepNumber,
          step: input.checkpoint.step,
          detail: input.checkpoint.detail,
          requiredBudgetIncreaseMicros: input.checkpoint.requiredBudgetIncreaseMicros,
          budgetHold: input.checkpoint.budgetHold,
        },
        supervisor: input.supervisor,
        reminder: input.reminder,
      });
      const response = await send(slackConfig.url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${slackConfig.token}`,
        },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        throw new Error(`n8n Slack recovery reminder failed (HTTP ${response.status})`);
      }
    },

    async resolveRecoveryCheckpoint(input: {
      run: RunIdentity;
      checkpointId: string;
      command: RecoveryCommand;
      actor: string;
      channel: RecoveryChannel;
      commandId: string;
      budgetDecisionId?: string | null;
      detail: string;
    }): Promise<{ checkpoint: RunCheckpoint | null; resolved: boolean }> {
      return store.resolveCheckpoint({
        run: { jiraKey: input.run.jiraKey, run: input.run.run },
        checkpointId: input.checkpointId,
        command: input.command,
        actor: input.actor,
        channel: input.channel,
        commandId: input.commandId,
        budgetDecisionId: input.budgetDecisionId ?? null,
        detail: input.detail,
      });
    },

    async approveBudgetViaRecoveryContinue(input: {
      run: RunIdentity;
      stepNumber: number;
      checkpointId: string;
      actor: string;
      channel: RecoveryChannel;
      commandId: string;
      increaseMicros: number;
      budget?: SimulationBudget;
    }): Promise<{ decisionId: string; duplicate: boolean }> {
      const decisionId = budgetApprovalDecisionId(input.run.jiraKey, input.run.run, input.checkpointId);
      const result = await budgets.recordTaskBudgetDecision({
        jiraKey: input.run.jiraKey,
        run: input.run.run,
        stepNumber: input.stepNumber,
        actor: input.actor,
        action: 'approve-increase',
        increaseMicros: input.increaseMicros,
        reason: `Explicit extra-budget approval via ${input.channel} continue command (${input.commandId})`,
        decisionId,
        budget: input.budget,
      });
      if (!result.duplicate) {
        await store.recordEvent({
          jiraKey: input.run.jiraKey,
          run: input.run.run,
          eventType: 'budget-approved-via-continue',
          stepNumber: input.stepNumber,
          step: null,
          actor: input.actor,
          channel: input.channel,
          detail: {
            checkpointId: input.checkpointId,
            commandId: input.commandId,
            decisionId: result.decisionId,
            increaseMicros: input.increaseMicros,
          },
        });
      }
      return result;
    },

    async recordRecoveryEvent(input: {
      run: RunIdentity;
      eventType: RecoveryEventType;
      stepNumber?: number;
      step?: Step;
      actor: string;
      channel: RecoveryChannel | 'workflow';
      detail: Record<string, unknown>;
    }): Promise<void> {
      await store.recordEvent({
        jiraKey: input.run.jiraKey,
        run: input.run.run,
        eventType: input.eventType,
        stepNumber: input.stepNumber ?? null,
        step: input.step ?? null,
        actor: input.actor,
        channel: input.channel,
        detail: input.detail,
      });
    },

    async recordRecoveryCommandOutcome(input: {
      commandId: string;
      jiraKey: string;
      run: number;
      checkpointId?: string | null;
      command: RecoveryCommand;
      actor: string;
      channel: RecoveryChannel;
      outcome: 'accepted' | 'duplicate' | 'stale' | 'invalid';
      budgetDecisionId?: string | null;
      detail: string;
    }): Promise<void> {
      await store.recordCommand(input);
    },
  };
}
