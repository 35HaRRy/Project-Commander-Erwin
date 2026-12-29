import { randomUUID } from 'node:crypto';
import { ServiceError, WorkflowNotFoundError, type Client } from '@temporalio/client';
import type { FastifyPluginAsync } from 'fastify';
import type { Pool } from 'pg';
import { workflowIdFor, type RunKey } from './contracts';
import type { pgCancellationStore } from './cancellation-store';
import { classifyJiraEditEvent, type ClassifiedJiraEdit, type JiraWebhookPayload } from './jira-edits';
import {
  jiraEditSignalName,
  recoveryCommands,
  recoveryUpdateName,
  type RecoveryCommand,
  type RecoveryCommandInput,
  type RecoveryCommandResult,
} from './run-recovery';
import { pgRunRecoveryStore } from './run-recovery-store';
import type { TaskSchedulerStore } from './task-scheduler-store';

export interface RunRecoveryControllerDeps {
  pool: Pool;
  client: Client;
  cancellationStore: ReturnType<typeof pgCancellationStore>;
  taskSchedulerStore?: TaskSchedulerStore;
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
  jiraSupervisors = [],
  requireJiraSupervisor = false,
}: RunRecoveryControllerDeps) {
  const store = pgRunRecoveryStore(pool);
  const allowedJiraSupervisors = new Set(
    jiraSupervisors.map((entry) => entry.trim().toLowerCase()).filter(Boolean),
  );

  function isAuthorizedJiraSupervisor(actor: string): boolean {
    if (!requireJiraSupervisor && allowedJiraSupervisors.size === 0) {
      return true;
    }
    return allowedJiraSupervisors.has(actor.trim().toLowerCase());
  }

  async function cancelRunWorkflow(run: RunKey, actor: string, reason: string) {
    let workflowId = workflowIdFor(run);
    let handle = client.workflow.getHandle(workflowId);
    let executionId: string | null = null;
    try {
      const description = await handle.describe();
      if (description.status.name === 'RUNNING') {
        executionId = description.runId;
      }
    } catch (error) {
      if (!isWorkflowClosedError(error)) throw error;
    }
    if (!executionId) {
      const jiraWorkflowId = `jira-lead/${run.jiraKey}/${run.run}`;
      const jiraHandle = client.workflow.getHandle(jiraWorkflowId);
      try {
        const description = await jiraHandle.describe();
        if (description.status.name === 'RUNNING') {
          workflowId = jiraWorkflowId;
          handle = jiraHandle;
          executionId = description.runId;
        }
      } catch (error) {
        if (!isWorkflowClosedError(error)) throw error;
      }
    }
    if (executionId) {
      await cancellationStore.requestCancellation({
        jiraKey: run.jiraKey,
        run: run.run,
        workflowId,
        executionId,
        actor,
        reason,
        scope: 'run',
      });
    }
    if (taskSchedulerStore) {
      const scheduled = await taskSchedulerStore.readTask(run);
      if (scheduled && (scheduled.status === 'queued' || (!executionId && scheduled.status === 'leased'))) {
        await taskSchedulerStore.finish(run, 'cancelled', reason);
      }
    }
    await store.recordEvent({
      jiraKey: run.jiraKey,
      run: run.run,
      eventType: 'jira-cancel-received',
      actor,
      channel: 'jira',
      detail: { reason, ...(executionId ? { executionId } : {}) },
    });
    try {
      await handle.cancel();
    } catch (error) {
      if (!isWorkflowClosedError(error)) throw error;
    }
  }

  async function submitRecoveryCommand(input: RecoveryCommandInput): Promise<RecoveryCommandResult> {
    const prior = await store.readCommand(input.commandId);
    if (prior) {
      const checkpoint = prior.checkpointId
        ? await store.readCheckpoint({ jiraKey: prior.jiraKey, run: prior.run }, prior.checkpointId)
        : await store.readLatestCheckpoint({ jiraKey: prior.jiraKey, run: prior.run });
      return {
        status: 'duplicate',
        command: prior.command,
        checkpoint,
        budgetDecisionId: prior.budgetDecisionId,
        detail: prior.detail,
      };
    }

    const handle = client.workflow.getHandle(workflowIdFor({ jiraKey: input.jiraKey, run: input.run }));
    try {
      return await handle.executeUpdate<RecoveryCommandResult, [RecoveryCommandInput]>(recoveryUpdateName, {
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

  async function handleJiraEdit(edit: ClassifiedJiraEdit): Promise<void> {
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
    }

    if (edit.cancelled) {
      const targetRun = await resolveTargetRun();
      if (targetRun !== null) {
        await cancelRunWorkflow(
          { jiraKey: edit.jiraKey, run: targetRun },
          edit.cancelled.actor,
          edit.cancelled.reason,
        );
      }
    }

    if (edit.descriptionChanged) {
      const targetRun = await resolveTargetRun();
      if (targetRun !== null) {
        const { eventId, description, descriptionSha256, actor } = edit.descriptionChanged;
        for (const workflowId of [workflowIdFor({ jiraKey: edit.jiraKey, run: targetRun }), `jira-lead/${edit.jiraKey}/${targetRun}`]) {
          try {
            await client.workflow.getHandle(workflowId).signal(jiraEditSignalName, {
              kind: 'description-changed', eventId, description, descriptionSha256, actor, occurredAt: edit.occurredAt,
            });
          } catch (error) {
            if (!isWorkflowClosedError(error)) throw error;
            continue;
          }
          await store.recordEvent({
            jiraKey: edit.jiraKey,
            run: targetRun,
            eventType: 'replan-queued',
            actor,
            channel: 'jira',
            detail: { eventId, descriptionSha256 },
          });
          break;
        }
      }
    }

    if (edit.recoveryCommand) {
      const targetRun = await resolveTargetRun();
      if (targetRun !== null) {
        if (!isAuthorizedJiraSupervisor(edit.recoveryCommand.actor)) {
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
          return;
        }
        const result = await submitRecoveryCommand({
          jiraKey: edit.jiraKey,
          run: targetRun,
          command: edit.recoveryCommand.command,
          actor: edit.recoveryCommand.actor,
          channel: 'jira',
          commandId: edit.recoveryCommand.commandId,
        });
        if (edit.recoveryCommand.command === 'cancel' && result.status === 'stale') {
          await cancelRunWorkflow(
            { jiraKey: edit.jiraKey, run: targetRun },
            edit.recoveryCommand.actor,
            'Cancelled via Jira recovery label erwin:cancel',
          );
        }
      }
    }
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
      channel: request.body.channel ?? 'api',
      commandId,
      ...(request.body.checkpointId ? { checkpointId: request.body.checkpointId } : {}),
      ...(request.body.executionId ? { executionId: request.body.executionId } : {}),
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
    const hasEdit = Boolean(edit.descriptionChanged || edit.cancelled || edit.reopened || edit.recoveryCommand);
    if (!hasEdit) {
      return reply.code(204).send();
    }
    await controller.handleJiraEdit(edit);
    return reply.code(202).send({
      jiraKey: edit.jiraKey,
      run: edit.run,
      descriptionChanged: Boolean(edit.descriptionChanged),
      cancelled: Boolean(edit.cancelled),
      reopened: Boolean(edit.reopened),
      recoveryCommand: edit.recoveryCommand?.command ?? null,
    });
  });
};
