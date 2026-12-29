import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  Client, Connection, WorkflowExecutionAlreadyStartedError, WorkflowIdReusePolicy, WorkflowNotFoundError,
} from '@temporalio/client';
import Fastify from 'fastify';
import { createApiPool } from './api-pool';
import { hasProjectPermission, parseEnvServiceTokenEntries, type UserPrincipal } from './auth';
import { registerAuthApi } from './auth-api';
import { registerAuthGuard } from './auth-middleware';
import { oauthConfigFromEnv } from './auth-oauth';
import { bootstrapPreauthorizedUsers, pgAuthStore } from './auth-store';
import { jiraDeliverySignal, scenarios, steps as stepNames, taskQueue, verificationScenarios, workflowIdFor, type Simulation } from './contracts';
import { decisionStore } from './decision-store';
import { assertProductionRuntimeConfig, resolveDatabaseConnectionString } from './deployment-security';
import { findRecordedExecution, readTimeline } from './events';
import { decisionActions, decisionUpdateName, type DecisionReply, type DecisionResult } from './human-decision';
import { findJiraExecution } from './jira-runs';
import { enqueueJiraRun } from './jira-scheduler-intake';
import { jiraFieldPattern, registerJiraWebhook } from './jira-webhook';
import { evidenceLink, gateId, registerSlackDecision, revisionId, slackTeamId, slackUserId } from './slack-decision';
import { pgBudgetStore } from './budget-store';
import { registerSharedBudgetApi } from './shared-budget-api';
import { registerProviderCapacityApi } from './provider-capacity-api';
import { registerProviderRoutingApi } from './provider-routing-api';
import { pgPrApprovalStore } from './pr-approval-store';
import { pgMergeQueueStore } from './merge-queue-store';
import { pgTriageStore } from './triage-store';
import { pgTaskPlanStore } from './planner-store';
import { pgCancellationStore, type RunCancellation } from './cancellation-store';
import { pgEmergencyControlsStore } from './emergency-controls-store';
import { registerEmergencyControlsApi } from './emergency-controls-api';
import { projectKeyFromJiraKey } from './auth';
import { createRunRecoveryController, registerRunRecoveryRoutes } from './run-recovery-api';
import { pgImplementationStore } from './implementation-store';
import { registerSubscriptionAccounts } from './subscription-accounts';
import { pgIndependentReviewStore } from './independent-review-store';
import { pgVerificationStore } from './verification-store';
import { pgAcceptanceTestStore } from './test-writer-store';
import { pgSubagentExecutionStore } from './subagent-execution-store';
import { registerDashboardApi } from './dashboard-api';
import { registerDashboardStatic } from './dashboard-static';
import { pgAgentTaskProposalStore } from './agent-task-proposals';
import { evaluateSchedulerTasks, registerTaskScheduler } from './task-scheduler-api';
import { createTaskSchedulerDispatcher, createTaskSchedulerExecutionProbe } from './task-scheduler-dispatch';
import { pgTaskSchedulerStore } from './task-scheduler-store';
import { registerAgentAssignments } from './agent-assignment-api';
import { validateRunAgentAssignments } from './agent-assignment-store';
import { pgPostMergeStore } from './post-merge-store';
import { registerPostMergeApi } from './post-merge-api';
import { pgDeploymentStore } from './deployment-store';
import { registerDeploymentApi } from './deployment-api';
import { registerRetroMemoryApi } from './retro-memory-api';
import { registerMemoryConsolidationApi } from './memory-consolidation-api';
import { registerIncidentTriageApi } from './incident-triage-api';
import { stuckWorkConfigFromEnv } from './stuck-work';
import { registerStuckWorkApi } from './stuck-work-api';
import { createStuckWorkSlackNotifier, pollTemporalStuckWork } from './stuck-work-monitor';
import { pgStuckWorkStore, pgStuckWorkWaitLookup } from './stuck-work-store';
import { registerRoleScorecardApi } from './role-scorecard-api';
import { registerTaskPrReportApi } from './task-pr-report-api';
import { pgJiraReconciliationStore } from './jira-reconciliation-store';
import { registerJiraReconciliationRoutes } from './jira-reconciliation-api';
import type { lead } from './workflows';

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
function publicApiBaseUrl(value: string | undefined): string {
  if (!value) return '';
  const url = evidenceLink(value, true);
  if (!url || url.search || url.hash) {
    throw new Error('PC_ERWIN_PUBLIC_API_URL must be an HTTPS URL, or loopback HTTP for local use, without credentials, query or fragment.');
  }
  return url.href.replace(/\/+$/, '');
}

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

async function main() {
  assertProductionRuntimeConfig('api', process.env);
  const connection = await Connection.connect({ address: process.env.TEMPORAL_ADDRESS });
  const temporal = new Client({ connection });
  const app = Fastify({ logger: true, ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  const pool = createApiPool(
    resolveDatabaseConnectionString(process.env.DATABASE_URL, process.env.DATABASE_PASSWORD),
    (err) => app.log.error({ err }, 'Idle PostgreSQL connection lost'),
  );

  const authStore = pgAuthStore(pool);
  await bootstrapPreauthorizedUsers(authStore, process.env.ERWIN_PREAUTHORIZED_USERS);
  const envServiceTokens = parseEnvServiceTokenEntries(process.env.ERWIN_SERVICE_TOKENS);
  const oauthConfig = oauthConfigFromEnv(process.env);
  await registerAuthGuard(app, { store: authStore, envServiceTokens });
  await registerAuthApi(app, { store: authStore, oauth: oauthConfig, envServiceTokens });

  const triageStore = pgTriageStore(pool);
  const taskPlanStore = pgTaskPlanStore(pool);
  const budgetStore = pgBudgetStore(pool);
  const prApprovalStore = pgPrApprovalStore(pool);
  const mergeQueueStore = pgMergeQueueStore(pool);
  const cancellationStore = pgCancellationStore(pool);
  const implementationStore = pgImplementationStore(pool);
  await app.register(registerSubscriptionAccounts, { pool });
  const independentReviewStore = pgIndependentReviewStore(pool);
  const verificationStore = pgVerificationStore(pool);
  const acceptanceTestStore = pgAcceptanceTestStore(pool);
  const subagentExecutionStore = pgSubagentExecutionStore(pool);
  const agentTaskProposalStore = pgAgentTaskProposalStore(pool);
  const taskSchedulerStore = pgTaskSchedulerStore(pool);
  const { JIRA_WEBHOOK_SECRET, JIRA_RUN_FIELD, JIRA_SUPERVISOR_ACTORS } = process.env;
  const jiraSupervisors = (JIRA_SUPERVISOR_ACTORS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const recoveryController = createRunRecoveryController({
    pool,
    client: temporal,
    cancellationStore,
    taskSchedulerStore,
    jiraSupervisors,
    requireJiraSupervisor: Boolean(JIRA_WEBHOOK_SECRET || jiraSupervisors.length > 0),
  });
  await app.register(registerRunRecoveryRoutes, {
    controller: recoveryController,
    allowUnsignedJiraEdits: !JIRA_WEBHOOK_SECRET,
  });
  await app.register(registerAgentAssignments, { pool });
  await app.register(registerPostMergeApi, { store: pgPostMergeStore(pool) });
  await app.register(registerDeploymentApi, { store: pgDeploymentStore(pool) });
  await app.register(registerRetroMemoryApi, { pool });
  await app.register(registerMemoryConsolidationApi, { pool });
  await app.register(registerIncidentTriageApi, { pool });
  const stuckWorkConfig = stuckWorkConfigFromEnv(process.env);
  const stuckWorkStore = pgStuckWorkStore(pool);
  const stuckWorkWaitLookup = pgStuckWorkWaitLookup(pool);
  const stuckWorkSupervisor = process.env.STUCK_WORK_SUPERVISOR_ID || process.env.SLACK_SUPERVISOR_ID;
  const stuckWorkNotifier = process.env.N8N_DECISION_URL && process.env.N8N_DECISION_TOKEN
    ? createStuckWorkSlackNotifier({ url: process.env.N8N_DECISION_URL, token: process.env.N8N_DECISION_TOKEN })
    : undefined;
  await app.register(registerStuckWorkApi, {
    store: stuckWorkStore,
    config: stuckWorkConfig,
    supervisor: stuckWorkSupervisor,
    notifier: stuckWorkNotifier,
  });
  let stuckWorkPollRunning = false;
  const stuckWorkTimer = setInterval(() => {
    if (stuckWorkPollRunning) return;
    stuckWorkPollRunning = true;
    void pollTemporalStuckWork({
      temporal,
      store: stuckWorkStore,
      config: stuckWorkConfig,
      lookupWaitKind: stuckWorkWaitLookup,
      supervisor: stuckWorkSupervisor,
      notifier: stuckWorkNotifier,
      onError: (error) => {
        app.log.error({ err: error }, 'Stuck-work workflow evaluation failed');
      },
    })
      .catch((error: unknown) => {
        app.log.error({ err: error }, 'Stuck-work Temporal poll failed');
      })
      .finally(() => { stuckWorkPollRunning = false; });
  }, stuckWorkConfig.checkIntervalMs);
  app.addHook('onClose', async () => clearInterval(stuckWorkTimer));
  await app.register(registerTaskPrReportApi, { pool });
  await app.register(registerRoleScorecardApi, { pool });
  await app.register(registerJiraReconciliationRoutes, {
    store: pgJiraReconciliationStore(pool),
    temporal,
  });

  const { SLACK_SIGNING_SECRET, SLACK_TEAM_ID, SLACK_SUPERVISOR_ID } = process.env;
  const decisionEvidenceBaseUrl = publicApiBaseUrl(process.env.PC_ERWIN_PUBLIC_API_URL);
  const emergencyControlsStore = pgEmergencyControlsStore(pool);
  await app.register(registerEmergencyControlsApi, {
    pool,
    temporal,
    cancellationStore,
    emergencyControlsStore,
    supervisor: SLACK_SUPERVISOR_ID,
    decisionEvidenceBaseUrl,
  });

  if (JIRA_WEBHOOK_SECRET || JIRA_RUN_FIELD) {
    if (!JIRA_WEBHOOK_SECRET || !JIRA_RUN_FIELD || !jiraFieldPattern.test(JIRA_RUN_FIELD)) {
      throw new Error('Set JIRA_WEBHOOK_SECRET and a valid JIRA_RUN_FIELD together to enable Jira intake.');
    }
    await app.register(registerJiraWebhook, {
      secret: JIRA_WEBHOOK_SECRET,
      runField: JIRA_RUN_FIELD,
      async recordStatus(jiraKey, status, occurredAt, transitionedTo) {
        await taskSchedulerStore.recordJiraBlocker(jiraKey, status, 'jira-webhook', occurredAt, transitionedTo);
      },
      async handleEdit(edit) {
        await recoveryController.handleJiraEdit(edit);
      },
      async routeRun(input, metadata) {
        if (await findJiraExecution(pool, input)) return;
        if (await cancellationStore.readCancellation(input)) return;
        if (await cancellationStore.unrecoveredKillSwitchForTask(input.jiraKey)) return;
        const effective = await emergencyControlsStore.effectiveControlForTask(input.jiraKey);
        if (!effective.intakeOpen) {
          await emergencyControlsStore.enqueueHeldTask({
            jiraKey: input.jiraKey,
            run: input.run,
            ...(metadata?.priority ? { priority: metadata.priority } : {}),
            ...(metadata?.blockedBy ? { blockedBy: metadata.blockedBy } : {}),
            source: 'jira-webhook',
            holdReason: effective.visibleReason ?? 'Intake is paused by an active control hold',
            payload: { input, ...(metadata ? { metadata } : {}) },
          });
          return;
        }
        const { task, created } = await enqueueJiraRun(taskSchedulerStore, {
          ...input,
          ...(metadata ? {
            projectKey: metadata.projectKey,
            priority: metadata.priority,
            readyAt: metadata.readyAt,
            blockedBy: metadata.blockedBy,
            blockerStatuses: metadata.blockerStatuses,
          } : {}),
          actor: 'jira-webhook',
        });
        if (!created && (task.status === 'leased' || task.status === 'running')) {
          try {
            await temporal.workflow.getHandle(`jira-lead/${input.jiraKey}/${input.run}`).signal(jiraDeliverySignal);
          } catch (error) {
            if (!(error instanceof WorkflowNotFoundError)) throw error;
          }
          return;
        }
        if (task.status === 'queued') {
          triggerSchedulerEvaluation();
        }
      },
    });
  }
  const taskSchedulerDispatch = createTaskSchedulerDispatcher({
    temporal,
    cancellationStore,
    emergencyControlsStore,
    supervisor: SLACK_SUPERVISOR_ID,
    decisionEvidenceBaseUrl,
  });
  await app.register(registerTaskScheduler, {
    store: taskSchedulerStore,
    dispatch: taskSchedulerDispatch,
    executionProbe: createTaskSchedulerExecutionProbe({ temporal }),
  });
  const schedulerPollMs = Number(process.env.SCHEDULER_POLL_MS ?? '5000');
  if (!Number.isInteger(schedulerPollMs) || schedulerPollMs < 1000 || schedulerPollMs > 60_000) {
    throw new Error('SCHEDULER_POLL_MS must be an integer between 1000 and 60000.');
  }
  let schedulerEvaluationRunning = false;
  let schedulerEvaluationPending = false;
  const triggerSchedulerEvaluation = () => {
    if (schedulerEvaluationRunning) {
      schedulerEvaluationPending = true;
      return;
    }
    schedulerEvaluationRunning = true;
    void evaluateSchedulerTasks(taskSchedulerStore, taskSchedulerDispatch)
      .catch((error: unknown) => {
        app.log.error({ err: error }, 'Scheduled Task evaluation failed');
      })
      .finally(() => {
        schedulerEvaluationRunning = false;
        if (schedulerEvaluationPending) {
          schedulerEvaluationPending = false;
          triggerSchedulerEvaluation();
        }
      });
  };
  const schedulerTimer = setInterval(triggerSchedulerEvaluation, schedulerPollMs);
  app.addHook('onClose', async () => clearInterval(schedulerTimer));
  const { readHumanDecision } = decisionStore(pool);
  const submitLeadDecision = async (input: DecisionReply): Promise<DecisionResult> => {
    const recorded = await pool.query<{ workflow_id: string }>(
      `SELECT workflow_id FROM lead_events_with_archive
       WHERE jira_key = $1 AND run = $2 AND execution_id = $3 AND step_number = 1
       LIMIT 1`,
      [input.jiraKey, input.run, input.executionId],
    );
    const workflowId = recorded.rows[0]?.workflow_id ?? workflowIdFor(input);
    const handle = temporal.workflow.getHandle(workflowId, input.executionId);
    try {
      const deadline = Date.now() + 2000;
      const retryUntil = Math.min(Date.now() + 750, deadline);
      let result = await connection.withDeadline(deadline,
        () => handle.executeUpdate<DecisionResult, [DecisionReply]>(decisionUpdateName, { args: [input] }));
      while (result.status === 'stale' && !result.current && Date.now() + 75 < retryUntil) {
        await delay(75);
        result = await connection.withDeadline(deadline,
          () => handle.executeUpdate<DecisionResult, [DecisionReply]>(decisionUpdateName, { args: [input] }));
      }
      return result;
    } catch (error) {
      if (!(error instanceof WorkflowNotFoundError)) throw error;
      const current = await readHumanDecision(input);
      if (!input.verifiedByServer && current && current.actor !== input.actor) return { status: 'unauthorized' };
      const exact = current?.gate === input.gate && current.revision === input.revision
        && (current.decisionRound ?? 1) === (input.decisionRound ?? 1);
      return { status: exact ? 'duplicate' : 'stale', current };
    }
  };
  await registerDashboardApi(app, {
    pool,
    submitDecision: (reply) => submitLeadDecision({ ...reply, verifiedByServer: true }),
    ...(SLACK_SUPERVISOR_ID ? { supervisor: SLACK_SUPERVISOR_ID } : {}),
  });
  await registerSharedBudgetApi(app, { pool });
  await registerProviderCapacityApi(app, { pool });
  await registerProviderRoutingApi(app, { pool });
  await registerDashboardStatic(app);
  if (SLACK_SIGNING_SECRET || SLACK_TEAM_ID || SLACK_SUPERVISOR_ID) {
    if (!SLACK_SIGNING_SECRET || !SLACK_TEAM_ID || !slackTeamId.test(SLACK_TEAM_ID)
      || !SLACK_SUPERVISOR_ID || !slackUserId.test(SLACK_SUPERVISOR_ID)) {
      throw new Error('Slack decisions require a signing secret, workspace ID, and supervisor user ID.');
    }
    await app.register(registerSlackDecision, {
      secret: SLACK_SIGNING_SECRET,
      team: SLACK_TEAM_ID,
      supervisor: SLACK_SUPERVISOR_ID,
      async authorizeSlackUser({ teamId, slackUserId: incomingSlackUserId, projectKey }) {
        const mapped = await authStore.findUserBySlack(teamId, incomingSlackUserId);
        if (mapped) {
          if (mapped.status !== 'active') return null;
          const principal: UserPrincipal = {
            kind: 'user',
            userId: mapped.userId,
            email: mapped.email,
            displayName: mapped.displayName,
            actor: mapped.email,
            globalRole: mapped.globalRole,
            projectRoles: mapped.projectRoles,
            sessionId: 'slack-decision',
            authenticatedAt: new Date().toISOString(),
          };
          return hasProjectPermission(principal, 'operator', projectKey) ? { actor: mapped.email } : null;
        }
        if (incomingSlackUserId === SLACK_SUPERVISOR_ID && teamId === SLACK_TEAM_ID) {
          return { actor: incomingSlackUserId };
        }
        return null;
      },
      submit: submitLeadDecision,
      submitRecovery: recoveryController.submitRecoveryCommand,
    });
  }

  app.get('/health', async () => {
    await Promise.all([
      pool.query('SELECT 1 FROM lead_events LIMIT 0'),
      pool.query('SELECT 1 FROM auth_users LIMIT 0'),
      pool.query('SELECT 1 FROM auth_sessions LIMIT 0'),
      pool.query('SELECT 1 FROM auth_service_tokens LIMIT 0'),
      pool.query('SELECT 1 FROM run_pinned_versions LIMIT 0'),
      pool.query('SELECT 1 FROM triage_decisions LIMIT 0'),
      pool.query('SELECT 1 FROM task_plans LIMIT 0'),
      pool.query('SELECT 1 FROM budget_accounts LIMIT 0'),
      pool.query('SELECT 1 FROM budget_monthly_resets LIMIT 0'),
      pool.query('SELECT 1 FROM budget_period_usage_snapshots LIMIT 0'),
      pool.query('SELECT 1 FROM provider_capacity_policies LIMIT 0'),
      pool.query('SELECT 1 FROM provider_capacity_steps LIMIT 0'),
      pool.query('SELECT 1 FROM provider_capacity_notifications LIMIT 0'),
      pool.query('SELECT 1 FROM provider_pace_resets LIMIT 0'),
      pool.query('SELECT 1 FROM run_cancellations LIMIT 0'),
      pool.query('SELECT 1 FROM run_artifacts LIMIT 0'),
      pool.query('SELECT 1 FROM lead_dispatches LIMIT 0'),
      pool.query('SELECT 1 FROM control_actions LIMIT 0'),
      pool.query('SELECT 1 FROM pr_approval_runs LIMIT 0'),
      pool.query('SELECT 1 FROM merge_queue_runs LIMIT 0'),
      pool.query('SELECT 1 FROM serialized_merge_runs LIMIT 0'),
      pool.query('SELECT 1 FROM post_merge_runs LIMIT 0'),
      pool.query('SELECT 1 FROM deployment_runs LIMIT 0'),
      pool.query('SELECT 1 FROM retro_runs LIMIT 0'),
      pool.query('SELECT 1 FROM memory_proposal_events LIMIT 0'),
      pool.query('SELECT 1 FROM memory_consolidation_runs LIMIT 0'),
      pool.query('SELECT 1 FROM memory_entries LIMIT 0'),
      pool.query('SELECT 1 FROM memory_entry_revisions LIMIT 0'),
      pool.query('SELECT 1 FROM memory_consolidation_pr_batches LIMIT 0'),
      pool.query('SELECT 1 FROM memory_consolidation_conflicts LIMIT 0'),
      pool.query('SELECT 1 FROM run_memory_context_pins LIMIT 0'),
      pool.query('SELECT 1 FROM incident_triage_runs LIMIT 0'),
      pool.query('SELECT 1 FROM skill_invocation_events LIMIT 0'),
      pool.query('SELECT 1 FROM human_decision_requests LIMIT 0'),
      pool.query('SELECT 1 FROM step_budget_reservations LIMIT 0'),
      pool.query('SELECT 1 FROM implementation_runs LIMIT 0'),
      pool.query('SELECT 1 FROM subscription_accounts LIMIT 0'),
      pool.query('SELECT 1 FROM independent_review_runs LIMIT 0'),
      pool.query('SELECT 1 FROM verification_runs LIMIT 0'),
      pool.query('SELECT 1 FROM acceptance_test_runs LIMIT 0'),
      pool.query('SELECT 1 FROM subagent_execution_runs LIMIT 0'),
      pool.query('SELECT 1 FROM agent_task_proposals LIMIT 0'),
      pool.query('SELECT 1 FROM subagent_child_runs LIMIT 0'),
      pool.query('SELECT 1 FROM task_scheduler_tasks LIMIT 0'),
      pool.query('SELECT 1 FROM task_scheduler_config LIMIT 0'),
      pool.query('SELECT 1 FROM task_scheduler_jira_blockers LIMIT 0'),
      pool.query('SELECT 1 FROM task_scheduler_events LIMIT 0'),
      pool.query('SELECT 1 FROM agent_assignment_versions LIMIT 0'),
      pool.query('SELECT 1 FROM agent_assignment_decision_options LIMIT 0'),
      pool.query('SELECT 1 FROM run_agent_assignment_pins LIMIT 0'),
      pool.query('SELECT 1 FROM stuck_work_incidents LIMIT 0'),
      pool.query('SELECT 1 FROM control_holds LIMIT 0'),
      pool.query('SELECT 1 FROM paused_runs LIMIT 0'),
      pool.query('SELECT 1 FROM intake_hold_queue LIMIT 0'),
      connection.workflowService.getSystemInfo({}),
      ...(JIRA_WEBHOOK_SECRET ? [pool.query('SELECT 1 FROM jira_runs LIMIT 0')] : []),
      ...(SLACK_SIGNING_SECRET ? [pool.query('SELECT 1 FROM human_decisions LIMIT 0')] : []),
    ]);
    return { status: 'ok' };
  });

  const runParamsSchema = {
    type: 'object',
    properties: { jiraKey, run: { type: 'string', pattern: '^[1-9][0-9]{0,9}$' } },
  };
  const actorSchema = { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' };
  const cancelBodySchema = {
    type: 'object',
    required: ['actor'],
    additionalProperties: false,
    properties: {
      actor: actorSchema,
      reason: { type: 'string', minLength: 1, maxLength: 500 },
    },
  };
  const parseRunParams = (params: { jiraKey: string; run: string }) => {
    const runNumber = Number(params.run);
    return runNumber > run.maximum ? null : { jiraKey: params.jiraKey, run: runNumber };
  };
  const cancellationResponse = (status: string, record: RunCancellation) => ({ status, ...record });

  app.post<{ Params: { jiraKey: string; run: string }; Body: { actor: string; reason?: string } }>(
    '/runs/:jiraKey/:run/cancel',
    { schema: { params: runParamsSchema, body: cancelBodySchema } },
    async (request, reply) => {
      const key = parseRunParams(request.params);
      if (!key) return reply.code(400).send({ message: 'Run number is out of range' });
      let workflowId = workflowIdFor(key);
      let handle = temporal.workflow.getHandle(workflowId);
      let description;
      try {
        description = await handle.describe();
      } catch (error) {
        if (!(error instanceof WorkflowNotFoundError)) throw error;
        workflowId = `jira-lead/${key.jiraKey}/${key.run}`;
        handle = temporal.workflow.getHandle(workflowId);
        try {
          description = await handle.describe();
        } catch (jiraError) {
          if (!(jiraError instanceof WorkflowNotFoundError)) throw jiraError;
          const existing = await cancellationStore.readCancellation(key);
          if (existing) return reply.code(200).send(cancellationResponse('already-cancelled', existing));
          return reply.code(404).send({ message: 'No active workflow found for this Run' });
        }
      }
      if (description.status.name !== 'RUNNING') {
        const existing = await cancellationStore.readCancellation(key);
        if (existing) return reply.code(200).send(cancellationResponse('already-cancelled', existing));
        return reply.code(409).send({ message: `Workflow is already ${description.status.name.toLowerCase()}` });
      }
      const requested = await cancellationStore.requestCancellation({
        ...key,
        workflowId,
        executionId: description.runId,
        actor: request.body.actor.trim(),
        ...(request.body.reason?.trim() && { reason: request.body.reason.trim() }),
        scope: 'run',
      });
      if (requested.duplicate) {
        try {
          await handle.cancel();
        } catch (error) {
          if (!(error instanceof WorkflowNotFoundError)) throw error;
        }
        return reply.code(200).send(cancellationResponse('already-cancelled', requested.record));
      }
      try {
        await handle.cancel();
      } catch (error) {
        if (!(error instanceof WorkflowNotFoundError)) throw error;
        await cancellationStore.deleteCancellation(key);
        return reply.code(409).send({ message: 'Workflow completed before cancellation was accepted' });
      }
      return reply.code(202).send(cancellationResponse('cancellation-requested', requested.record));
    },
  );

  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/cancellation', {
    schema: { params: runParamsSchema },
  }, async (request, reply) => {
    const key = parseRunParams(request.params);
    if (!key) return reply.code(400).send({ message: 'Run number is out of range' });
    const record = await cancellationStore.readCancellation(key);
    if (!record) return reply.code(404).send({ message: 'No cancellation record found for this Run' });
    return record;
  });

  app.post<{ Body: { actor: string; confirmation?: string; reason?: string } }>('/kill-switch', {
    schema: {
      body: {
        type: 'object',
        required: ['actor'],
        additionalProperties: false,
        properties: {
          actor: actorSchema,
          confirmation: { type: 'string', minLength: 1, maxLength: 200 },
          reason: { type: 'string', minLength: 1, maxLength: 500 },
        },
      },
    },
  }, async (request, reply) => {
    if (request.body.confirmation !== 'cancel-all-active-workflows') {
      return reply.code(400).send({ message: 'Kill switch requires confirmation: cancel-all-active-workflows' });
    }
    const actor = request.body.actor.trim();
    const reason = request.body.reason?.trim();
    await cancellationStore.escalateIncompleteRunCancellationsToKillSwitch();
    const cancelledWorkflows: string[] = [];
    const seen = new Set<string>();
    const cancelLead = async (identity: { jiraKey: string; run: number; workflowId: string }) => {
      if (seen.has(identity.workflowId)) return;
      seen.add(identity.workflowId);
      const handle = temporal.workflow.getHandle(identity.workflowId);
      let description;
      try {
        description = await handle.describe();
      } catch (error) {
        if (!(error instanceof WorkflowNotFoundError)) throw error;
        const existing = await cancellationStore.readCancellation(identity);
        if (existing?.scope === 'run') await cancellationStore.escalateCancellationToKillSwitch(identity);
        if (!existing) {
          await cancellationStore.requestCancellation({
            jiraKey: identity.jiraKey,
            run: identity.run,
            workflowId: identity.workflowId,
            executionId: randomUUID(),
            actor,
            ...(reason && { reason }),
            scope: 'kill-switch',
          });
        }
        return;
      }
      if (description.status.name !== 'RUNNING') return;
      const requested = await cancellationStore.requestCancellation({
        jiraKey: identity.jiraKey,
        run: identity.run,
        workflowId: identity.workflowId,
        executionId: description.runId,
        actor,
        ...(reason && { reason }),
        scope: 'kill-switch',
      });
      if (requested.duplicate && requested.record.scope === 'run') {
        await cancellationStore.escalateCancellationToKillSwitch(identity);
      }
      try {
        await handle.cancel();
        cancelledWorkflows.push(identity.workflowId);
      } catch (error) {
        if (!(error instanceof WorkflowNotFoundError)) throw error;
        if (!requested.duplicate) await cancellationStore.deleteCancellation(identity);
      }
    };

    for (const identity of await cancellationStore.activeLeadRuns()) await cancelLead(identity);
    const leadId = /^lead\/([A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9})\/([1-9][0-9]{0,9})$/;
    for await (const execution of temporal.workflow.list({ query: 'ExecutionStatus="Running"' })) {
      const match = execution.workflowId.match(leadId);
      if (match) {
        await cancelLead({ jiraKey: match[1], run: Number(match[2]), workflowId: execution.workflowId });
      } else if (execution.type === 'jiraLead') {
        const jiraMatch = execution.workflowId.match(/^jira-lead\/([A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9})\/([1-9][0-9]{0,9})$/);
        if (jiraMatch) {
          await cancelLead({ jiraKey: jiraMatch[1], run: Number(jiraMatch[2]), workflowId: execution.workflowId });
        }
      }
    }

    await cancellationStore.recordControlAction({
      actionId: typeof request.headers['idempotency-key'] === 'string' && request.headers['idempotency-key'].trim()
        ? `kill-switch:${request.headers['idempotency-key'].trim().slice(0, 150)}`
        : randomUUID(),
      actor,
      ...(reason && { reason }),
      detail: { cancelledWorkflows },
    });
    return reply.code(202).send({
      status: 'kill-switch-requested', actor, cancelledWorkflows, cancelledCount: cancelledWorkflows.length,
    });
  });

  app.post<{ Params: { jiraKey: string }; Body: { actor: string; reason?: string } }>('/tasks/:jiraKey/recover', {
    schema: {
      params: { type: 'object', properties: { jiraKey } },
      body: cancelBodySchema,
    },
  }, async (request, reply) => {
    const recoveredRuns = await cancellationStore.recoverTask(
      request.params.jiraKey,
      request.body.actor.trim(),
      request.body.reason?.trim(),
    );
    if (!recoveredRuns) return reply.code(409).send({ message: 'No unrecovered cancellation exists for this Task' });
    return { status: 'recovered', jiraKey: request.params.jiraKey, recoveredRuns };
  });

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
    const input = request.body;
    const supervisor = input.supervisor ?? SLACK_SUPERVISOR_ID;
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
      if (assignmentPreflight.validation.status === 'invalid') {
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

  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/triage', {
    schema: { params: { type: 'object', properties: { jiraKey, run: { type: 'string', pattern: '^[1-9][0-9]{0,9}$' } } } },
  }, async (request, reply) => {
    const runNumber = Number(request.params.run);
    if (runNumber > run.maximum) return reply.code(400).send({ message: 'Run number is out of range' });
    const record = await triageStore.readRunTriage({ jiraKey: request.params.jiraKey, run: runNumber });
    if (!record) return reply.code(404).send({ message: 'No triage record found for this Run' });
    return record;
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/plan', {
    schema: { params: { type: 'object', properties: { jiraKey, run: { type: 'string', pattern: '^[1-9][0-9]{0,9}$' } } } },
  }, async (request, reply) => {
    const runNumber = Number(request.params.run);
    if (runNumber > run.maximum) return reply.code(400).send({ message: 'Run number is out of range' });
    const record = await taskPlanStore.readPlan({ jiraKey: request.params.jiraKey, run: runNumber });
    if (!record) return reply.code(404).send({ message: 'No Task plan found for this Run' });
    return record;
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/acceptance-tests', {
    schema: { params: { type: 'object', properties: { jiraKey, run: { type: 'string', pattern: '^[1-9][0-9]{0,9}$' } } } },
  }, async (request, reply) => {
    const runNumber = Number(request.params.run);
    if (runNumber > run.maximum) return reply.code(400).send({ message: 'Run number is out of range' });
    const plan = await taskPlanStore.readPlan({ jiraKey: request.params.jiraKey, run: runNumber });
    const record = plan
      ? await acceptanceTestStore.readRun({ jiraKey: request.params.jiraKey, run: runNumber }, plan.planSha256)
      : null;
    if (!record) return reply.code(404).send({ message: 'No acceptance test record found for the current plan revision' });
    return record;
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/subagent-execution', {
    schema: { params: { type: 'object', properties: { jiraKey, run: { type: 'string', pattern: '^[1-9][0-9]{0,9}$' } } } },
  }, async (request, reply) => {
    const runNumber = Number(request.params.run);
    if (runNumber > run.maximum) return reply.code(400).send({ message: 'Run number is out of range' });
    const record = await subagentExecutionStore.readRun({ jiraKey: request.params.jiraKey, run: runNumber });
    if (!record) return reply.code(404).send({ message: 'No subagent execution record found for this Run' });
    return record;
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/agent-task-proposals', {
    schema: { params: { type: 'object', properties: { jiraKey, run: { type: 'string', pattern: '^[1-9][0-9]{0,9}$' } } } },
  }, async (request, reply) => {
    const parsed = parseRunParams(request.params);
    if (!parsed) return reply.code(400).send({ message: 'Run number is out of range' });
    const records = await agentTaskProposalStore.list(parsed);
    if (!records.length) return reply.code(404).send({ message: 'No agent Task proposals found for this Run' });
    return { proposals: records };
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/implementation', {
    schema: { params: { type: 'object', properties: { jiraKey, run: { type: 'string', pattern: '^[1-9][0-9]{0,9}$' } } } },
  }, async (request, reply) => {
    const runNumber = Number(request.params.run);
    if (runNumber > run.maximum) return reply.code(400).send({ message: 'Run number is out of range' });
    const record = await implementationStore.read({ jiraKey: request.params.jiraKey, run: runNumber });
    if (!record) return reply.code(404).send({ message: 'No native implementation record found for this Run' });
    return record;
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/verification', {
    schema: { params: { type: 'object', properties: { jiraKey, run: { type: 'string', pattern: '^[1-9][0-9]{0,9}$' } } } },
  }, async (request, reply) => {
    const runNumber = Number(request.params.run);
    if (runNumber > run.maximum) return reply.code(400).send({ message: 'Run number is out of range' });
    const record = await verificationStore.read({ jiraKey: request.params.jiraKey, run: runNumber });
    if (!record) return reply.code(404).send({ message: 'No verification record found for this Run' });
    return record;
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/pr-approval', {
    schema: { params: { type: 'object', properties: { jiraKey, run: { type: 'string', pattern: '^[1-9][0-9]{0,9}$' } } } },
  }, async (request, reply) => {
    const runNumber = Number(request.params.run);
    if (runNumber > run.maximum) return reply.code(400).send({ message: 'Run number is out of range' });
    const record = await prApprovalStore.read({ jiraKey: request.params.jiraKey, run: runNumber });
    if (!record) return reply.code(404).send({ message: 'No PR approval record found for this Run' });
    return record;
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/merge-queue', {
    schema: { params: { type: 'object', properties: { jiraKey, run: { type: 'string', pattern: '^[1-9][0-9]{0,9}$' } } } },
  }, async (request, reply) => {
    const runNumber = Number(request.params.run);
    if (runNumber > run.maximum) return reply.code(400).send({ message: 'Run number is out of range' });
    const record = await mergeQueueStore.read({ jiraKey: request.params.jiraKey, run: runNumber });
    if (!record) return reply.code(404).send({ message: 'No merge queue record found for this Run' });
    return record;
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/independent-review', {
    schema: { params: { type: 'object', properties: { jiraKey, run: { type: 'string', pattern: '^[1-9][0-9]{0,9}$' } } } },
  }, async (request, reply) => {
    const runNumber = Number(request.params.run);
    if (runNumber > run.maximum) return reply.code(400).send({ message: 'Run number is out of range' });
    const record = await independentReviewStore.read({ jiraKey: request.params.jiraKey, run: runNumber });
    if (!record) return reply.code(404).send({ message: 'No independent review record found for this Run' });
    return record;
  });

  app.get<{ Params: { jiraKey: string } }>('/tasks/:jiraKey/budget', {
    schema: { params: { type: 'object', properties: { jiraKey } } },
  }, async (request, reply) => {
    const record = await budgetStore.readTaskBudget(request.params.jiraKey);
    if (!record) return reply.code(404).send({ message: 'No budget record found for this Task' });
    return record;
  });

  app.addHook('onClose', async () => { await Promise.all([pool.end(), connection.close()]); });
  await app.listen({ host: '0.0.0.0', port: 3000 });
  process.once('SIGTERM', () => { void app.close(); });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
