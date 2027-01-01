import { randomUUID } from 'node:crypto';
import { ServiceError, WorkflowNotFoundError, type Client } from '@temporalio/client';
import type { FastifyPluginAsync } from 'fastify';
import type { Pool } from 'pg';
import { workflowIdFor, type RunKey } from './contracts';
import type { pgCancellationStore } from './cancellation-store';
import { classifyJiraEditEvent, type ClassifiedJiraEdit, type JiraWebhookPayload } from './jira-edits';
import {
  budgetHoldActions,
  type BudgetHoldAction,
  jiraEditSignalName,
  recoveryCommands,
  recoveryUpdateName,
  type RecoveryCommand,
  type RecoveryCommandInput,
  type RecoveryCommandResult,
} from './run-recovery';
import { pgRunRecoveryStore } from './run-recovery-store';
import type { TaskSchedulerStore } from './task-scheduler-store';

export interface UndeliverableSignal {
  kind: 'description-changed' | 'cancelled' | 'recovery-command';
  reason: string;
  detail: string;
}

export interface JiraEditDeliveryReport {
  jiraKey: string;
  targetRun: number | null;
  workflowId: string | null;
  executionId: string | null;
  delivered: boolean;
  undeliverableSignals: UndeliverableSignal[];
  ignoredFormattingOnly: boolean;
}

export interface RunRecoveryControllerDeps {
  pool: Pool;
  client: Client;
  cancellationStore: ReturnType<typeof pgCancellationStore>;
  taskSchedulerStore?: TaskSchedulerStore;
  store?: ReturnType<typeof pgRunRecoveryStore>;
  jiraSupervisors?: string[];
  requireJiraSupervisor?: boolean;
}

const jiraKeyPattern = '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$';
const runParamPattern = '^[1-9][0-9]{0,9}$';
const maxRunNumber = 2_147_483_647;

function isWorkflowClosedError(error: unknown): boolean {
  if (error instanceof WorkflowNotFoundError) return true;
  if (error instanceof ServiceError) {
    const cause = error.cause as { code?: number } | undefined;
    return cause?.code === 5 || cause?.code === 9;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /workflow execution already completed|workflow not found/i.test(message);
}

export function createRunRecoveryController({
  pool,
  client,
  cancellationStore,
  taskSchedulerStore,
  store: storeOverride,
  jiraSupervisors = [],
  requireJiraSupervisor = false,
}: RunRecoveryControllerDeps) {
  const store = storeOverride ?? pgRunRecoveryStore(pool);
  const allowedJiraSupervisors = new Set(
    jiraSupervisors.map((entry) => entry.trim().toLowerCase()).filter(Boolean),
  );

  function isAuthorizedJiraSupervisor(actor: string): boolean {
    if (!requireJiraSupervisor && allowedJiraSupervisors.size === 0) {
      return true;
    }
    return allowedJiraSupervisors.has(actor.trim().toLowerCase());
  }

  async function resolveActiveExecution(
    run: RunKey,
    options?: { requestedExecutionId?: string; checkpointId?: string },
  ): Promise<
    | {
      status: 'active';
      workflowId: string;
      executionId: string;
      handle: ReturnType<Client['workflow']['getHandle']>;
    }
    | {
      status: 'stale' | 'not-found';
      detail: string;
      workflowId: string | null;
      executionId: string | null;
    }
  > {
    const requestedExecutionId = options?.requestedExecutionId;
    const checkpoint = options?.checkpointId
      ? await store.readCheckpoint(run, options.checkpointId)
      : null;
    const stored = checkpoint
      ? { workflowId: checkpoint.workflowId, executionId: checkpoint.executionId }
      : await store.findStoredRunExecution(run);

    if (requestedExecutionId && stored?.executionId && stored.executionId !== requestedExecutionId) {
      return {
        status: 'stale',
        detail: 'Execution ID does not match the active stored Run execution',
        workflowId: stored.workflowId,
        executionId: stored.executionId,
      };
    }

    const candidates = [
      ...(stored?.workflowId ? [stored.workflowId] : []),
      `jira-lead/${run.jiraKey}/${run.run}`,
      workflowIdFor(run),
    ].filter((value, index, array) => Boolean(value) && array.indexOf(value) === index);

    let sawClosed = false;
    let lastWorkflowId = stored?.workflowId ?? null;
    let lastExecutionId = stored?.executionId ?? null;

    for (const workflowId of candidates) {
      const handle = client.workflow.getHandle(workflowId);
      try {
        const description = await handle.describe();
        lastWorkflowId = workflowId;
        lastExecutionId = description.runId;
        if (description.status.name === 'RUNNING') {
          if (requestedExecutionId && description.runId !== requestedExecutionId) {
            return {
              status: 'stale',
              detail: 'Execution ID does not match the running Temporal execution',
              workflowId,
              executionId: description.runId,
            };
          }
          return {
            status: 'active',
            workflowId,
            executionId: description.runId,
            handle: client.workflow.getHandle(workflowId, description.runId),
          };
        }
        sawClosed = true;
      } catch (error) {
        if (!isWorkflowClosedError(error)) throw error;
      }
    }

    return {
      status: sawClosed || stored ? 'stale' : 'not-found',
      detail: 'Run workflow is already finished or no longer running',
      workflowId: lastWorkflowId,
      executionId: lastExecutionId,
    };
  }

  async function cancelRunWorkflow(
    run: RunKey,
    actor: string,
    reason: string,
  ): Promise<{ delivered: boolean; workflowId: string | null; executionId: string | null; detail: string }> {
    const resolved = await resolveActiveExecution(run);
    if (resolved.status !== 'active') {
      if (taskSchedulerStore) {
        const scheduled = await taskSchedulerStore.readTask(run);
        if (scheduled && (scheduled.status === 'queued' || scheduled.status === 'leased')) {
          await taskSchedulerStore.finish(run, 'cancelled', reason);
          await store.recordEvent({
            jiraKey: run.jiraKey,
            run: run.run,
            eventType: 'jira-cancel-received',
            actor,
            channel: 'jira',
            detail: {
              reason,
              workflowId: null,
              executionId: null,
              schedulerStatus: scheduled.status,
            },
          });
          return {
            delivered: true,
            workflowId: null,
            executionId: null,
            detail: 'Cancelled queued scheduled Run before dispatch',
          };
        }
      }
      await store.recordEvent({
        jiraKey: run.jiraKey,
        run: run.run,
        eventType: 'signal-delivery-failed',
        actor,
        channel: 'jira',
        detail: {
          signalKind: 'cancelled',
          reason: resolved.status,
          detail: resolved.detail,
          workflowId: resolved.workflowId,
          executionId: resolved.executionId,
        },
      });
      return {
        delivered: false,
        workflowId: resolved.workflowId,
        executionId: resolved.executionId,
        detail: resolved.detail,
      };
    }

    if (taskSchedulerStore) {
      const scheduled = await taskSchedulerStore.readTask(run);
      if (scheduled && scheduled.status === 'queued') {
        await taskSchedulerStore.finish(run, 'cancelled', reason);
      }
    }

    await cancellationStore.requestCancellation({
      jiraKey: run.jiraKey,
      run: run.run,
      workflowId: resolved.workflowId,
      executionId: resolved.executionId,
      actor,
      reason,
      scope: 'run',
    });
    await store.recordEvent({
      jiraKey: run.jiraKey,
      run: run.run,
      eventType: 'jira-cancel-received',
      actor,
      channel: 'jira',
      detail: {
        reason,
        workflowId: resolved.workflowId,
        executionId: resolved.executionId,
      },
    });
    try {
      await resolved.handle.cancel();
      return {
        delivered: true,
        workflowId: resolved.workflowId,
        executionId: resolved.executionId,
        detail: 'Cancellation delivered to active Run execution',
      };
    } catch (error) {
      if (!isWorkflowClosedError(error)) throw error;
      const detail = 'Run workflow closed before cancellation was delivered';
      await store.recordEvent({
        jiraKey: run.jiraKey,
        run: run.run,
        eventType: 'signal-delivery-failed',
        actor,
        channel: 'jira',
        detail: {
          signalKind: 'cancelled',
          reason: 'workflow-closed',
          detail,
          workflowId: resolved.workflowId,
          executionId: resolved.executionId,
        },
      });
      return {
        delivered: false,
        workflowId: resolved.workflowId,
        executionId: resolved.executionId,
        detail,
      };
    }
  }

  async function submitRecoveryCommand(input: RecoveryCommandInput): Promise<RecoveryCommandResult> {
    const prior = await store.readCommand(input.commandId);
    if (prior) {
      // The command ID is an idempotency key, never a capability to read
      // another Project's checkpoint or to replay a different operation.
      const stale = (): RecoveryCommandResult => ({
        status: 'stale', command: input.command, checkpoint: null,
        detail: 'Command ID is already bound to a different recovery request',
      });
      if (prior.jiraKey !== input.jiraKey || prior.run !== input.run
        || (input.checkpointId !== undefined && prior.checkpointId !== input.checkpointId)
        || prior.command !== input.command || prior.actor !== input.actor || prior.channel !== input.channel) {
        return stale();
      }
      const checkpoint = prior.checkpointId
        ? await store.readCheckpoint({ jiraKey: input.jiraKey, run: input.run }, prior.checkpointId)
        : await store.readLatestCheckpoint({ jiraKey: input.jiraKey, run: input.run });
      if (input.executionId && checkpoint?.executionId !== input.executionId) return stale();
      return {
        status: prior.outcome === 'accepted' || prior.outcome === 'duplicate' ? 'duplicate' : prior.outcome,
        command: prior.command,
        checkpoint,
        budgetDecisionId: prior.budgetDecisionId,
        detail: prior.detail,
      };
    }

    const resolved = await resolveActiveExecution(
      { jiraKey: input.jiraKey, run: input.run },
      { requestedExecutionId: input.executionId, checkpointId: input.checkpointId },
    );
    if (resolved.status !== 'active') {
      const checkpoint = input.checkpointId
        ? await store.readCheckpoint({ jiraKey: input.jiraKey, run: input.run }, input.checkpointId)
        : await store.readLatestCheckpoint({ jiraKey: input.jiraKey, run: input.run });
      await store.recordCommand({
        commandId: input.commandId,
        jiraKey: input.jiraKey,
        run: input.run,
        checkpointId: input.checkpointId ?? checkpoint?.checkpointId ?? null,
        command: input.command,
        actor: input.actor,
        channel: input.channel,
        outcome: 'stale',
        detail: resolved.detail,
      });
      return {
        status: 'stale',
        command: input.command,
        checkpoint,
        detail: resolved.detail,
      };
    }

    try {
      return await resolved.handle.executeUpdate<RecoveryCommandResult, [RecoveryCommandInput]>(recoveryUpdateName, {
        args: [input],
      });
    } catch (error) {
      if (isWorkflowClosedError(error)) {
        const checkpoint = input.checkpointId
          ? await store.readCheckpoint({ jiraKey: input.jiraKey, run: input.run }, input.checkpointId)
          : await store.readLatestCheckpoint({ jiraKey: input.jiraKey, run: input.run });
        const detail = 'Run workflow is already finished or no longer running';
        await store.recordCommand({
          commandId: input.commandId,
          jiraKey: input.jiraKey,
          run: input.run,
          checkpointId: input.checkpointId ?? checkpoint?.checkpointId ?? null,
          command: input.command,
          actor: input.actor,
          channel: input.channel,
          outcome: 'stale',
          detail,
        });
        return {
          status: 'stale',
          command: input.command,
          checkpoint,
          detail,
        };
      }
      throw error;
    }
  }

  async function handleJiraEdit(edit: ClassifiedJiraEdit): Promise<JiraEditDeliveryReport> {
    const resolveTargetRun = async (): Promise<number | null> => {
      if (edit.run !== null) return edit.run;
      const active = await store.findLatestActiveRun(edit.jiraKey);
      if (active) return active.run;
      if (taskSchedulerStore) {
        const queued = (await taskSchedulerStore.listTasks())
          .filter((task) => task.jiraKey === edit.jiraKey && (task.status === 'queued' || task.status === 'leased'))
          .sort((left, right) => right.run - left.run)[0];
        if (queued) return queued.run;
      }
      return null;
    };

    const undeliverableSignals: UndeliverableSignal[] = [];
    let targetRun: number | null = null;
    let workflowId: string | null = null;
    let executionId: string | null = null;
    let delivered = false;
    let ignoredFormattingOnly = false;

    const reconcilerCorrection = edit.reopened !== null && edit.reopened.previousRun !== null
      && await store.consumeReconcilerCorrection({
        jiraKey: edit.jiraKey,
        run: edit.reopened.previousRun,
        fromStatus: edit.reopened.fromStatus,
        toStatus: edit.reopened.toStatus,
        eventId: edit.reopened.eventId,
      });
    if (edit.reopened && !reconcilerCorrection) {
      await store.allocateReopenRun({
        reopenEventId: edit.reopened.eventId,
        jiraKey: edit.jiraKey,
        previousRun: edit.reopened.previousRun,
        fromStatus: edit.reopened.fromStatus,
        toStatus: edit.reopened.toStatus,
        actor: edit.reopened.actor,
      });
      delivered = true;
    }

    if (edit.cancelled) {
      targetRun = await resolveTargetRun();
      if (targetRun === null) {
        undeliverableSignals.push({
          kind: 'cancelled',
          reason: 'no-active-run',
          detail: `No active Run found for ${edit.jiraKey}`,
        });
      } else {
        const cancelResult = await cancelRunWorkflow(
          { jiraKey: edit.jiraKey, run: targetRun },
          edit.cancelled.actor,
          edit.cancelled.reason,
        );
        workflowId = cancelResult.workflowId;
        executionId = cancelResult.executionId;
        if (cancelResult.delivered) {
          delivered = true;
        } else {
          undeliverableSignals.push({
            kind: 'cancelled',
            reason: 'workflow-not-running',
            detail: cancelResult.detail,
          });
        }
      }
    }

    if (edit.descriptionChanged) {
      targetRun = targetRun ?? await resolveTargetRun();
      if (targetRun === null) {
        undeliverableSignals.push({
          kind: 'description-changed',
          reason: 'no-active-run',
          detail: `No active Run found for ${edit.jiraKey}`,
        });
      } else {
        const resolved = await resolveActiveExecution({ jiraKey: edit.jiraKey, run: targetRun });
        workflowId = resolved.workflowId;
        executionId = resolved.executionId;
        if (resolved.status !== 'active') {
          await store.recordEvent({
            jiraKey: edit.jiraKey,
            run: targetRun,
            eventType: 'signal-delivery-failed',
            actor: edit.descriptionChanged.actor,
            channel: 'jira',
            detail: {
              signalKind: 'description-changed',
              eventId: edit.descriptionChanged.eventId,
              reason: resolved.status,
              detail: resolved.detail,
              workflowId: resolved.workflowId,
              executionId: resolved.executionId,
            },
          });
          undeliverableSignals.push({
            kind: 'description-changed',
            reason: resolved.status,
            detail: resolved.detail,
          });
        } else {
          try {
            await resolved.handle.signal(jiraEditSignalName, {
              kind: 'description-changed',
              eventId: edit.descriptionChanged.eventId,
              description: edit.descriptionChanged.description,
              descriptionSha256: edit.descriptionChanged.descriptionSha256,
              actor: edit.descriptionChanged.actor,
              occurredAt: edit.occurredAt,
            });
            await store.recordEvent({
              jiraKey: edit.jiraKey,
              run: targetRun,
              eventType: 'replan-queued',
              actor: edit.descriptionChanged.actor,
              channel: 'jira',
              detail: {
                eventId: edit.descriptionChanged.eventId,
                descriptionSha256: edit.descriptionChanged.descriptionSha256,
                workflowId: resolved.workflowId,
                executionId: resolved.executionId,
              },
            });
            delivered = true;
          } catch (error) {
            if (!isWorkflowClosedError(error)) throw error;
            const detail = 'Run workflow closed before Jira edit signal was delivered';
            await store.recordEvent({
              jiraKey: edit.jiraKey,
              run: targetRun,
              eventType: 'signal-delivery-failed',
              actor: edit.descriptionChanged.actor,
              channel: 'jira',
              detail: {
                signalKind: 'description-changed',
                eventId: edit.descriptionChanged.eventId,
                reason: 'workflow-closed',
                detail,
                workflowId: resolved.workflowId,
                executionId: resolved.executionId,
              },
            });
            undeliverableSignals.push({
              kind: 'description-changed',
              reason: 'workflow-closed',
              detail,
            });
          }
        }
      }
    } else if (edit.formattingOnlyDescriptionChange) {
      ignoredFormattingOnly = true;
      targetRun = targetRun ?? await resolveTargetRun();
      if (targetRun !== null) {
        const stored = await store.findStoredRunExecution({ jiraKey: edit.jiraKey, run: targetRun });
        workflowId = stored?.workflowId ?? null;
        executionId = stored?.executionId ?? null;
        await store.recordEvent({
          jiraKey: edit.jiraKey,
          run: targetRun,
          eventType: 'replan-ignored-formatting',
          actor: edit.formattingOnlyDescriptionChange.actor,
          channel: 'jira',
          detail: {
            eventId: edit.formattingOnlyDescriptionChange.eventId,
            descriptionSha256: edit.formattingOnlyDescriptionChange.descriptionSha256,
            ...(workflowId ? { workflowId } : {}),
            ...(executionId ? { executionId } : {}),
          },
        });
      }
    }

    if (edit.recoveryCommand) {
      targetRun = targetRun ?? await resolveTargetRun();
      if (targetRun === null) {
        undeliverableSignals.push({
          kind: 'recovery-command',
          reason: 'no-active-run',
          detail: `No active Run found for ${edit.jiraKey}`,
        });
      } else if (!isAuthorizedJiraSupervisor(edit.recoveryCommand.actor)) {
        await store.recordEvent({
          jiraKey: edit.jiraKey,
          run: targetRun,
          eventType: 'jira-recovery-unauthorized',
          actor: edit.recoveryCommand.actor,
          channel: 'jira',
          detail: {
            command: edit.recoveryCommand.command,
            commandId: edit.recoveryCommand.commandId,
          },
        });
        undeliverableSignals.push({
          kind: 'recovery-command',
          reason: 'unauthorized',
          detail: `Actor ${edit.recoveryCommand.actor} is not an authorized Jira supervisor`,
        });
      } else {
        const result = await submitRecoveryCommand({
          jiraKey: edit.jiraKey,
          run: targetRun,
          command: edit.recoveryCommand.command,
          actor: edit.recoveryCommand.actor,
          channel: 'jira',
          commandId: edit.recoveryCommand.commandId,
        });
        if (result.status === 'accepted' || result.status === 'duplicate') {
          delivered = true;
        } else if (edit.recoveryCommand.command === 'cancel' && result.status === 'stale') {
          const cancelResult = await cancelRunWorkflow(
            { jiraKey: edit.jiraKey, run: targetRun },
            edit.recoveryCommand.actor,
            'Cancelled via Jira recovery label erwin:cancel',
          );
          workflowId = cancelResult.workflowId;
          executionId = cancelResult.executionId;
          if (cancelResult.delivered) {
            delivered = true;
          } else {
            undeliverableSignals.push({
              kind: 'recovery-command',
              reason: 'stale',
              detail: cancelResult.detail,
            });
          }
        } else {
          await store.recordEvent({
            jiraKey: edit.jiraKey,
            run: targetRun,
            eventType: 'signal-delivery-failed',
            actor: edit.recoveryCommand.actor,
            channel: 'jira',
            detail: {
              signalKind: 'recovery-command',
              command: edit.recoveryCommand.command,
              commandId: edit.recoveryCommand.commandId,
              reason: result.status,
              detail: result.detail,
            },
          });
          undeliverableSignals.push({
            kind: 'recovery-command',
            reason: result.status,
            detail: result.detail,
          });
        }
      }
    }

    return {
      jiraKey: edit.jiraKey,
      targetRun,
      workflowId,
      executionId,
      delivered,
      undeliverableSignals,
      ignoredFormattingOnly,
    };
  }

  return {
    store,
    submitRecoveryCommand,
    handleJiraEdit,
  };
}

export type RunRecoveryController = ReturnType<typeof createRunRecoveryController>;

interface RecoveryBody {
  command: RecoveryCommand;
  actor: string;
  channel?: 'slack' | 'jira' | 'api';
  commandId?: string;
  checkpointId?: string;
  executionId?: string;
  budgetAction?: BudgetHoldAction;
  extraBudgetMicros?: number;
  reason?: string;
}

export const registerRunRecoveryRoutes: FastifyPluginAsync<{
  controller: RunRecoveryController;
  allowUnsignedJiraEdits?: boolean;
}> = async (
  app,
  { controller, allowUnsignedJiraEdits = false },
) => {
  app.post<{ Params: { jiraKey: string; run: string }; Body: RecoveryBody }>('/runs/:jiraKey/:run/recovery', {
    schema: {
      params: {
        type: 'object',
        properties: {
          jiraKey: { type: 'string', pattern: jiraKeyPattern },
          run: { type: 'string', pattern: runParamPattern },
        },
      },
      body: {
        type: 'object',
        required: ['command', 'actor'],
        additionalProperties: false,
        properties: {
          command: { type: 'string', enum: recoveryCommands },
          actor: { type: 'string', minLength: 1, maxLength: 200 },
          channel: { type: 'string', enum: ['slack', 'jira', 'api'] },
          commandId: { type: 'string', minLength: 1, maxLength: 200 },
          checkpointId: { type: 'string', minLength: 1, maxLength: 128 },
          executionId: { type: 'string', pattern: '^[a-f\\d]{8}(?:-[a-f\\d]{4}){3}-[a-f\\d]{12}$' },
          budgetAction: { type: 'string', enum: budgetHoldActions },
          extraBudgetMicros: { type: 'integer', minimum: 1, maximum: 1_000_000_000_000_000 },
          reason: { type: 'string', minLength: 1, maxLength: 500 },
        },
      },
    },
  }, async (request, reply) => {
    const runNumber = Number(request.params.run);
    if (!Number.isInteger(runNumber) || runNumber < 1 || runNumber > maxRunNumber) {
      return reply.code(400).send({ message: 'Run number is out of range' });
    }
    const actor = request.body.actor.trim();
    if (!actor) return reply.code(400).send({ message: 'Actor is required' });
    const commandId = request.body.commandId?.trim() || `api:${randomUUID()}`;
    const result = await controller.submitRecoveryCommand({
      jiraKey: request.params.jiraKey,
      run: runNumber,
      command: request.body.command,
      actor,
      // Signed Slack and Jira callbacks use their own authenticated adapters.
      // An HTTP caller cannot declare an audit channel on their behalf.
      channel: 'api',
      commandId,
      ...(request.body.checkpointId ? { checkpointId: request.body.checkpointId } : {}),
      ...(request.body.executionId ? { executionId: request.body.executionId } : {}),
      ...(request.body.budgetAction ? { budgetAction: request.body.budgetAction } : {}),
      ...(request.body.extraBudgetMicros !== undefined ? { extraBudgetMicros: request.body.extraBudgetMicros } : {}),
      ...(request.body.reason ? { reason: request.body.reason.trim() } : {}),
    });
    const statusCode = result.status === 'accepted' || result.status === 'duplicate'
      ? 200
      : result.status === 'stale'
        ? 409
        : 400;
    return reply.code(statusCode).send(result);
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/recovery', {
    schema: {
      params: {
        type: 'object',
        properties: {
          jiraKey: { type: 'string', pattern: jiraKeyPattern },
          run: { type: 'string', pattern: runParamPattern },
        },
      },
    },
  }, async (request, reply) => {
    const runNumber = Number(request.params.run);
    if (!Number.isInteger(runNumber) || runNumber < 1 || runNumber > maxRunNumber) {
      return reply.code(400).send({ message: 'Run number is out of range' });
    }
    return controller.store.readRunRecovery({ jiraKey: request.params.jiraKey, run: runNumber });
  });

  app.get<{ Params: { jiraKey: string } }>('/tasks/:jiraKey/reopens', {
    schema: {
      params: {
        type: 'object',
        properties: {
          jiraKey: { type: 'string', pattern: jiraKeyPattern },
        },
      },
    },
  }, async (request) => {
    const reopens = await controller.store.listReopens(request.params.jiraKey);
    return { jiraKey: request.params.jiraKey, reopens };
  });

  app.post<{ Params: { jiraKey: string }; Body: JiraWebhookPayload & { runField?: string } }>('/tasks/:jiraKey/jira-edits', {
    schema: {
      params: {
        type: 'object',
        properties: {
          jiraKey: { type: 'string', pattern: jiraKeyPattern },
        },
      },
      body: {
        type: 'object',
      },
    },
  }, async (request, reply) => {
    if (!allowUnsignedJiraEdits) {
      return reply.code(401).send({
        message: 'Unsigned Jira edit requests are disabled; use signed POST /webhooks/jira.',
      });
    }
    const runField = typeof request.body.runField === 'string' && /^customfield_[1-9][0-9]*$/.test(request.body.runField)
      ? request.body.runField
      : (process.env.JIRA_RUN_FIELD || 'customfield_10001');
    const payload: JiraWebhookPayload = {
      ...request.body,
      webhookEvent: request.body.webhookEvent ?? 'jira:issue_updated',
      issue: {
        ...request.body.issue,
        key: request.params.jiraKey,
      },
    };
    const edit = classifyJiraEditEvent(payload, runField);
    const hasEdit = Boolean(
      edit.descriptionChanged
      || edit.formattingOnlyDescriptionChange
      || edit.cancelled
      || edit.reopened
      || edit.recoveryCommand,
    );
    if (!hasEdit) {
      return reply.code(204).send();
    }
    const delivery = await controller.handleJiraEdit(edit);
    const statusCode = delivery.undeliverableSignals.length > 0 && !edit.reopened ? 409 : 202;
    return reply.code(statusCode).send({
      jiraKey: edit.jiraKey,
      run: delivery.targetRun ?? edit.run,
      workflowId: delivery.workflowId,
      executionId: delivery.executionId,
      delivered: delivery.delivered,
      descriptionChanged: Boolean(edit.descriptionChanged),
      ignoredFormattingOnly: delivery.ignoredFormattingOnly,
      cancelled: Boolean(edit.cancelled),
      reopened: Boolean(edit.reopened),
      recoveryCommand: edit.recoveryCommand?.command ?? null,
      undeliverableSignals: delivery.undeliverableSignals,
    });
  });
};
