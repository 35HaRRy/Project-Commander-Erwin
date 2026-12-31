import {
  Client,
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdReusePolicy,
  WorkflowNotFoundError,
} from '@temporalio/client';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { validateRunAgentAssignments } from './agent-assignment-store';
import { projectKeyFromJiraKey } from './auth';
import type { pgCancellationStore } from './cancellation-store';
import type { EmergencyControlsStore } from './emergency-controls-store';
import {
  scenarios,
  steps as stepNames,
  taskQueue,
  verificationScenarios,
  workflowIdFor,
  type Simulation,
} from './contracts';
import { findRecordedExecution, readTimeline } from './events';
import { decisionActions } from './human-decision';
import { SIMULATED_WRITES_DISABLED_MESSAGE } from './simulation-policy';
import { evidenceLink, gateId, revisionId } from './slack-decision';
import type { lead } from './workflows';

export interface SimulatedRunRoutesOptions {
  pool: Pool;
  temporal: Client;
  cancellationStore: ReturnType<typeof pgCancellationStore>;
  emergencyControlsStore?: EmergencyControlsStore;
  allowSimulatedWrites?: boolean;
  defaultSupervisor?: string;
  decisionEvidenceBaseUrl?: string;
}

const jiraKey = { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$' };
const run = { type: 'integer', minimum: 1, maximum: 2_147_483_647 };

const decisionSchema = {
  type: 'object',
  required: ['gate', 'revision', 'reason', 'evidenceUrl', 'actions'],
  additionalProperties: false,
  properties: {
    gate: { type: 'string', pattern: gateId.source },
    revision: { type: 'string', pattern: revisionId.source },
    reason: { type: 'string', minLength: 1, maxLength: 500 },
    evidenceUrl: { type: 'string', minLength: 1, maxLength: 2000 },
    actions: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', enum: decisionActions } },
  },
};

const taskSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 500 },
    description: { type: 'string', maxLength: 10_000 },
    acceptanceCriteria: { type: 'array', maxItems: 100, items: { type: 'string', minLength: 1, maxLength: 1000 } },
    labels: { type: 'array', maxItems: 50, items: { type: 'string', minLength: 1, maxLength: 100 } },
    workType: { type: 'string', minLength: 1, maxLength: 100 },
    affectedPaths: { type: 'array', maxItems: 200, items: { type: 'string', minLength: 1, maxLength: 500 } },
    estimatedFileCount: { type: 'integer', minimum: 0, maximum: 100_000 },
    project: {
      type: 'object',
      additionalProperties: false,
      properties: {
        confidential: { type: 'boolean' },
        permittedProviders: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 100 } },
        standardsOverrides: {
          type: 'object',
          additionalProperties: false,
          properties: {
            requireAcceptanceCriteria: { type: 'boolean' },
            requireAffectedPaths: { type: 'boolean' },
            additionalSpecificationSections: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 100 } },
            additionalPlannerInstructions: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 300 } },
          },
        },
      },
    },
  },
};

const agentTaskProposalSchema = {
  type: 'array',
  maxItems: 50,
  items: {
    type: 'object',
    required: ['kind', 'title', 'summary'],
    additionalProperties: false,
    properties: {
      kind: {
        type: 'string',
        enum: ['rejection', 'in-scope-work', 'budget-extension'],
      },
      title: { type: 'string', minLength: 1, maxLength: 255 },
      summary: { type: 'string', minLength: 1, maxLength: 4_000 },
      evidenceUrl: { type: 'string', minLength: 1, maxLength: 2_000, pattern: '^https://' },
    },
  },
};

const microUsd = { type: 'integer', minimum: 0, maximum: 1_000_000_000_000_000 };
const tokenCount = { type: 'integer', minimum: 0, maximum: 1_000_000_000_000 };
const budgetAccountId = { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,127}$' };
const budgetSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    globalAccountId: budgetAccountId,
    globalCeilingMicros: microUsd,
    projectAccountId: budgetAccountId,
    projectCeilingMicros: microUsd,
    taskCeilingMicros: microUsd,
    stepCeilingMicros: microUsd,
    bufferPercent: { type: 'integer', minimum: 10, maximum: 15 },
    billingMode: { type: 'string', enum: ['subscription', 'api'] },
    price: {
      type: 'object',
      required: ['inputMicrosPerMillionTokens', 'outputMicrosPerMillionTokens'],
      additionalProperties: false,
      properties: {
        inputMicrosPerMillionTokens: microUsd,
        outputMicrosPerMillionTokens: microUsd,
      },
    },
    steps: {
      type: 'array',
      maxItems: stepNames.length,
      items: {
        type: 'object',
        required: ['step', 'estimatedInputTokens', 'estimatedOutputTokens'],
        additionalProperties: false,
        properties: {
          step: { type: 'string', enum: stepNames },
          estimatedInputTokens: tokenCount,
          estimatedOutputTokens: tokenCount,
          actualInputTokens: tokenCount,
          actualOutputTokens: tokenCount,
          billingMode: { type: 'string', enum: ['subscription', 'api'] },
        },
      },
    },
    approvalEvidenceUrl: { type: 'string', minLength: 1, maxLength: 2000 },
    approvalIncreaseMicros: { type: 'integer', minimum: 1, maximum: 1_000_000_000_000_000 },
  },
};

const subagentSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    transientFailureSubtaskId: { type: 'string', minLength: 1, maxLength: 100 },
  },
};

const verificationSchema = {
  type: 'object',
  required: ['scenario'],
  additionalProperties: false,
  properties: {
    scenario: { type: 'string', enum: verificationScenarios },
  },
};

const planSchema = {
  type: 'object',
  required: ['subtasks'],
  additionalProperties: false,
  properties: {
    subtasks: {
      type: 'array',
      maxItems: 100,
      items: {
        type: 'object',
        required: ['id'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 100 },
          files: { type: 'array', maxItems: 100, items: { type: 'string', minLength: 1, maxLength: 500 } },
          module: { type: 'string', minLength: 1, maxLength: 100 },
          dependsOn: { type: 'array', maxItems: 50, items: { type: 'string', minLength: 1, maxLength: 100 } },
          needsSeparateContext: { type: 'boolean' },
        },
      },
    },
  },
};

export async function registerSimulatedRunRoutes(
  app: FastifyInstance,
  options: SimulatedRunRoutesOptions,
): Promise<void> {
  const {
    pool,
    temporal,
    cancellationStore,
    emergencyControlsStore,
    allowSimulatedWrites = false,
    defaultSupervisor,
    decisionEvidenceBaseUrl,
  } = options;

  app.post<{ Body: Simulation }>('/simulated-runs', {
    schema: {
      body: {
        type: 'object',
        required: ['jiraKey', 'run'],
        additionalProperties: false,
        properties: {
          jiraKey,
          run,
          scenario: { type: 'string', enum: scenarios },
          task: taskSchema,
          plan: planSchema,
          decision: decisionSchema,
          verification: verificationSchema,
          budget: budgetSchema,
          subagent: subagentSchema,
          agentTaskProposals: agentTaskProposalSchema,
          supervisor: { type: 'string', minLength: 1, maxLength: 200 },
          recovery: {
            type: 'object',
            additionalProperties: false,
            properties: {
              enabled: { type: 'boolean' },
              budgetBlockViaRecovery: { type: 'boolean' },
              pauseOnFailure: { type: 'boolean' },
              pauseAtStep: { type: 'string', enum: stepNames },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    if (!allowSimulatedWrites) {
      return reply.code(403).send({ message: SIMULATED_WRITES_DISABLED_MESSAGE });
    }
    const input = request.body;
    const supervisor = input.supervisor ?? defaultSupervisor;
    const exactCancellation = await cancellationStore.readCancellation(input);
    if (exactCancellation) {
      return reply.code(202).send({
        jiraKey: input.jiraKey, run: input.run,
        workflowId: exactCancellation.workflowId, executionId: exactCancellation.executionId,
      });
    }
    const unrecoveredKillSwitch = await cancellationStore.unrecoveredKillSwitchForTask(input.jiraKey);
    if (unrecoveredKillSwitch) {
      return reply.code(409).send({
        message: 'Task has a kill-switch cancellation; deliberate per-Task recovery is required before dispatching a new Run',
      });
    }
    if (emergencyControlsStore) {
      const effectiveControl = await emergencyControlsStore.effectiveControlForProject(projectKeyFromJiraKey(input.jiraKey));
      if (!effectiveControl.intakeOpen) {
        const queued = await emergencyControlsStore.enqueueHeldTask({
          jiraKey: input.jiraKey,
          run: input.run,
          source: 'simulated-run',
          priority: 'P2',
          holdReason: effectiveControl.visibleReason ?? 'Intake is paused by an active control hold',
          payload: input as unknown as Record<string, unknown>,
        });
        return reply.code(202).send({
          status: 'queued-due-to-hold',
          queued: true,
          jiraKey: input.jiraKey,
          run: input.run,
          holdType: effectiveControl.activeHold?.holdType ?? null,
          holdScope: effectiveControl.activeHold?.scope ?? null,
          reason: effectiveControl.visibleReason ?? 'Intake is paused by an active control hold',
          enqueuedAt: queued.task.enqueuedAt,
        });
      }
    }
    if (input.decision && !supervisor) return reply.code(503).send({ message: 'Slack decisions are disabled' });
    if (input.decision && (!input.decision.reason.trim() || !evidenceLink(input.decision.evidenceUrl))) {
      return reply.code(400).send({ message: 'A decision requires a reason and an HTTPS evidence link' });
    }
    if (input.budget?.approvalEvidenceUrl && !evidenceLink(input.budget.approvalEvidenceUrl)) {
      return reply.code(400).send({ message: 'Budget approval evidence must be an HTTPS link' });
    }
    const workflowId = workflowIdFor(input);
    let executionId = await findRecordedExecution(pool, input, workflowId);
    if (!executionId) {
      const assignmentPreflight = await validateRunAgentAssignments(pool, input);
      if (assignmentPreflight.validation.status === 'invalid' && !assignmentPreflight.hold) {
        return reply.code(422).send({
          message: 'Agent assignments are not executable from the assignment decision table',
          setup: { action: 'connect-subscription-accounts' },
          validation: assignmentPreflight.validation,
        });
      }
      await cancellationStore.registerLeadDispatch({ jiraKey: input.jiraKey, run: input.run, workflowId });
      let handle;
      try {
        handle = await temporal.workflow.start<typeof lead>('lead', {
          args: supervisor ? [input, supervisor, decisionEvidenceBaseUrl] : [input],
          taskQueue,
          workflowId,
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
        });
        executionId = handle.firstExecutionRunId;
      } catch (error) {
        if (!(error instanceof WorkflowExecutionAlreadyStartedError)) {
          await cancellationStore.deleteLeadDispatch(input);
          throw error;
        }
        handle = temporal.workflow.getHandle(workflowId);
        executionId = (await handle.describe()).runId;
      }
      const racingCancellation = await cancellationStore.readCancellation(input);
      if (racingCancellation) {
        await cancellationStore.attachCancellationExecution(input, executionId);
        try {
          await handle.cancel();
        } catch (error) {
          if (!(error instanceof WorkflowNotFoundError)) throw error;
        }
      }
    }
    request.log.info({ jiraKey: input.jiraKey, workflowId, executionId }, 'Simulated Run accepted');
    return reply.code(202).send({ jiraKey: input.jiraKey, run: input.run, workflowId, executionId });
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/simulated-runs/:jiraKey/:run/events', {
    schema: { params: { type: 'object', properties: { jiraKey, run: { type: 'string', pattern: '^[1-9][0-9]{0,9}$' } } } },
  }, async (request, reply) => {
    const runNumber = Number(request.params.run);
    if (runNumber > run.maximum) return reply.code(400).send({ message: 'Run number is out of range' });
    return readTimeline(pool, { jiraKey: request.params.jiraKey, run: runNumber });
  });
}
