import { createRunSkillRecorder } from './role-skill-evidence';
import { prepareProviderFallback, applyProviderFallback } from './provider-fallback-store.js';
import type {FallbackDenialProof} from './provider-fallback-policy.js';
import { createRunToolPermissionPolicy, toolPermissionStore } from './tool-permission-store';
import type { DecisionReply } from './human-decision';
import { emitTelemetry } from './telemetry';
import { ApplicationFailure, Context } from '@temporalio/activity';
import type { AgentProvider } from './acp-validation';
import type { Pool } from 'pg';
import type { DescriptionRecheckResult } from './jira-activities';
import type { RunIdentity, SimulatedPlanInput, SimulatedTaskInput, Simulation, SimulationBudget, Step } from './contracts';
import { projectKeyFromJiraKey } from './auth';
import { claimReviewNotices, markReviewNoticeSent, recordReviewHold, releaseReviewHold, type ReviewPolicyNotice } from './review-consent-store';
import { recordCancellationOutcome, recordOutcome, recordStart, recordUnstartedFailure } from './events';
import type { DecisionOutcome, DecisionRequest } from './human-decision';
import { BudgetInputError, costForStep, reservationCostForStep } from './budget';
import { pgBudgetStore } from './budget-store';
import { TriageRoutingError } from './triage';
import { defaultStage1Bundle, type Stage1Bundle } from './triage-rules';
import { createTriageRunner, NativePlanRiskScopeError, pgTriageStore } from './triage-store';
import { assessTaskReadiness, resolvePlanningStandards, type ReadinessAssessment } from './readiness';
import { assertPlanUsesStandards, assertTaskPlanUsesRequiredFiles, createClaudePlannerPrompt, createTaskPlan, taskPlanSha256, type ClarityResolution } from './planner';
import { pgTaskPlanStore, type TaskPlanRecord } from './planner-store';
import { pgCancellationStore } from './cancellation-store';
import { descriptionSha256 } from './jira-reconciliation';
import { createPrApprovalActivities } from './pr-approval-activities';
import { createRetroMemoryActivities } from './retro-memory-activities';
import { createMemoryConsolidationActivities } from './memory-consolidation-activities';
import { createMergeQueueActivities } from './merge-queue-activities';
import {
  PlannerCancelledError,
  runClaudeCodePlanner,
  throwIfPlannerCancelled,
  writeTaskPlanArtifacts,
} from './claude-planner';
import type { ExecutionModeDecision, TriageOutcome } from './triage';
import { runNativeImplementation, BuildPrerequisiteBlocked, type NativeImplementationResult } from './implementation';
import { submitConfirmedBuildPrerequisite } from './build-prerequisite-proposals';
import { ImplementerCancelledError } from './claude-implementer';
import { pgImplementationStore } from './implementation-store';
import { createIndependentReviewActivities, type IndependentReviewActivityConfig } from './independent-review-activities';
import { createVerificationActivities, type VerificationActivityConfig } from './verification-activities';
import { pgTaskSchedulerStore } from './task-scheduler-store';
import type { SchedulerTerminalOutcome } from './task-scheduler';
import { createTestWriterActivities, type TestWriterActivityConfig } from './test-writer-activities';
import { AgentAssignmentValidationError, pinRunAgentAssignments } from './agent-assignment-store';
import { resolvePinnedAgentExecution, type PinnedAgentExecution } from './agent-execution';
import { createSubagentExecutionActivities } from './subagent-execution-activities';
import { createRunRecoveryActivities } from './run-recovery-activities';
import { createWorkflowStepControlActivities } from './emergency-controls-activities';
import { pgSubagentExecutionStore } from './subagent-execution-store';
import {
  createAgentTaskProposalNotifier,
  createJiraAgentTaskClient,
  creatableAgentTaskKinds,
  pgAgentTaskProposalStore,
  processAgentTaskProposals as processAgentTaskProposalRecords,
} from './agent-task-proposals';
import { createPostMergeActivities, type PostMergeActivityConfig } from './post-merge-activities';
import { createDeploymentActivities } from './deployment-activities';
import type { DeploymentActivityConfig } from './deployment-config';
import { createProjectDeliveryResolver } from './project-delivery';


async function runBudgetActivity<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof BudgetInputError) {
      throw ApplicationFailure.nonRetryable(error.message, 'BudgetInputInvalid');
    }
    throw error;
  }
}


function currentActivityContext(): Context | null {
  try {
    return Context.current();
  } catch {
    return null;
  }
}

const simulatedOutcomes: Record<Step, string> = {
  intake: 'Simulated acceptance of a ready synthetic Jira Task',
  triage: 'Simulated rule decision: low risk, mid tier, native execution',
  'clarity-gate': 'Simulated Definition of Ready passed; no clarification required',
  plan: 'Simulated specification prepared; no files written',
  implement: 'Simulated implementation and TDD; no repository changes',
  verify: 'Simulated CI passed',
  'independent-review': 'Simulated independent review passed',
  'human-approval': 'Simulated approval; no decision requested from a real supervisor',
  'merge-and-deploy': 'Simulated merge; deploy skipped (no deploy label)',
  'post-merge': 'Simulated summary and retro; no memory changes',
  close: 'Simulated Done; no Jira update sent',
};

export interface PlannerActivityConfig {
  command?: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export type ImplementationActivityConfig = VerificationActivityConfig & IndependentReviewActivityConfig;

export interface AgentTaskProposalActivityConfig {
  jira?: {
    baseUrl: string;
    projectKey: string;
    authorization: string;
    runField: string;
    cloudId?: string;
  };
  slack?: {
    url: string;
    token: string;
  };
}

export interface ProducedTaskPlan {
  record: TaskPlanRecord;
  reassessment: ExecutionModeDecision;
}

export function createActivities(
  pool: Pool,
  getCurrentBundle: () => Stage1Bundle | Promise<Stage1Bundle> = () => defaultStage1Bundle(),
  plannerConfig: PlannerActivityConfig = {},
  implementationConfig: ImplementationActivityConfig = {},
  testWriterConfig: TestWriterActivityConfig = {},
  agentTaskProposalConfig: AgentTaskProposalActivityConfig = {},
  postMergeConfig: PostMergeActivityConfig = {},
  deploymentConfig: DeploymentActivityConfig = {},
) {
  const triageRunner = createTriageRunner(pgTriageStore(pool), getCurrentBundle);
  async function assertNativePlanRiskScope(run: RunIdentity, index: number, paths: readonly string[], role: 'planner' | 'implementer') {
    try {
      await triageRunner.assertNativePlanRiskScope(run, paths);
    } catch (error) {
      if (!(error instanceof NativePlanRiskScopeError)) throw error;
      emitTelemetry('lead.role.rejected', { role, roleReason: error.reason, outcome: 'rejected' });
      await recordOutcome(pool, run, index, 'failed', error.message, false);
      // A changed initial risk classification needs operator intervention, not
      // automatic retry, model fallback, or a synthetic human approval.
      throw ApplicationFailure.nonRetryable(error.message, role === 'planner' ? 'PlannerOutputInvalid' : 'NativePlanRiskScopeBlocked');
    }
  }
  const budgetStore = pgBudgetStore(pool);
  const planStore = pgTaskPlanStore(pool);
  const cancellationStore = pgCancellationStore(pool);
  const implementationStore = pgImplementationStore(pool);
  const subagentExecutionStore = pgSubagentExecutionStore(pool);
  const projectDelivery = implementationConfig.projectDelivery ?? createProjectDeliveryResolver({
    pool,
    credentialBrokerCommand: implementationConfig.credentialBrokerCommand,
  });
  async function handleBuildPrerequisite(run: RunIdentity, fingerprint: string, supervisor: string | undefined,
    step: Step, index: number, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw new ImplementerCancelledError();
    const jira = agentTaskProposalConfig.jira;
    let detail = 'Isolated build prerequisite blocked the affected step; the Project tracker or supervisor is not configured for proposals.';
    if (jira && supervisor && jira.projectKey === projectKeyFromJiraKey(run.jiraKey)) {
      try {
        const proposed = await submitConfirmedBuildPrerequisite(pool, run, fingerprint,
          supervisor, createJiraAgentTaskClient(jira), jira.projectKey, signal);
        const taskKey = proposed.results[0]?.createdTaskKey;
        detail = taskKey
          ? `Isolated build prerequisite blocked the affected step; linked Task proposal ${taskKey}. Human resolution required.`
          : 'Isolated build prerequisite blocked the affected step; no linked proposal yet.';
      } catch {
        if (signal?.aborted) throw new ImplementerCancelledError();
        detail = 'Isolated build prerequisite blocked the affected step; proposal reconciliation requires supervisor attention.';
      }
    }
    emitTelemetry('lead.build.prerequisite', { outcome: 'failed', step, stepNumber: index });
    return detail;
  }
  const scopedImplementationConfig: ImplementationActivityConfig = {
    ...implementationConfig,
    projectDelivery,
    handleBuildPrerequisite,
  };
  const mergeQueueActivities = createMergeQueueActivities(pool, scopedImplementationConfig);
  const memoryConsolidationActivities = createMemoryConsolidationActivities(pool);
  return {
    recordToolPermissionDecision: (run: RunIdentity, reply: DecisionReply) => toolPermissionStore(pool).submit(run, reply),
    ...createWorkflowStepControlActivities(pool),
    ...createTestWriterActivities(pool, {
      ...testWriterConfig,
      handleBuildPrerequisite,
      projectDelivery: testWriterConfig.projectDelivery ?? projectDelivery,
      artifactRegistrar: (artifact) => cancellationStore.registerRunArtifact(artifact.run, artifact.artifactType, artifact.artifactKey, artifact.detail),
    }),
    ...createVerificationActivities(pool, scopedImplementationConfig),
    ...mergeQueueActivities,
    async pinRunAssignments(
      run: RunIdentity,
      task?: SimulatedTaskInput,
      options: { holdSupported?: boolean; requirePolicy?: boolean } = {},
    ): Promise<{ status: 'pinned' | 'held'; notices: ReviewPolicyNotice[] }> {
      try {
        const pinned = await pinRunAgentAssignments(pool, { jiraKey: run.jiraKey, run: run.run, task }, {
          requirePolicy: options.requirePolicy === true || Boolean(plannerConfig.command || implementationConfig.command),
        });
        if (pinned.status === 'held') {
          if (!options.holdSupported) {
            throw ApplicationFailure.nonRetryable('No eligible independent reviewer is available for this Run', 'AgentAssignmentInvalid');
          }
          await recordReviewHold(pool, run, 'intake', pinned.hold);
        } else {
          await releaseReviewHold(pool, run);
          await memoryConsolidationActivities.pinRunMemoryContext(run);
        }
        return { status: pinned.status, notices: await claimReviewNotices(pool, projectKeyFromJiraKey(run.jiraKey)) };
      } catch (error) {
        if (error instanceof AgentAssignmentValidationError) {
          throw ApplicationFailure.nonRetryable(error.message, 'AgentAssignmentInvalid');
        }
        throw error;
      }
    },
    /** Replaced by the Jira activity when Jira is configured. */
    recheckTaskDescription: (async () => ({ status: 'unavailable' })) as (
      run: RunIdentity, description?: string,
    ) => Promise<DescriptionRecheckResult>,
    async recordJiraIntakeStep(run: RunIdentity, detail: string) {
      await recordStart(pool, run, 1, 'intake', false);
      await recordOutcome(pool, run, 1, 'succeeded', detail, false);
    },
    async recordRunWorkflowVersion(run: RunIdentity, workflowVersion: string, patchId: string, initialDescription?: string) {
      const initialSha = descriptionSha256(initialDescription ?? '');
      try {
        await pool.query(
          `INSERT INTO run_workflow_versions (
             jira_key, run, workflow_id, execution_id, workflow_version, patch_id, build_id, initial_description_sha256
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (jira_key, run, execution_id) DO UPDATE SET
             workflow_id = EXCLUDED.workflow_id,
             workflow_version = EXCLUDED.workflow_version,
             patch_id = EXCLUDED.patch_id,
             build_id = COALESCE(EXCLUDED.build_id, run_workflow_versions.build_id),
             initial_description_sha256 = COALESCE(EXCLUDED.initial_description_sha256, run_workflow_versions.initial_description_sha256),
             recorded_at = NOW()`,
          [run.jiraKey, run.run, run.workflowId, run.executionId, workflowVersion, patchId, process.env.WORKER_BUILD_ID?.trim() || null, initialSha],
        );
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === '42P01' || code === '42703') return;
        throw error;
      }
    },
    async cleanupCancelledRun(
      run: RunIdentity,
      index: number,
      step: Step,
      budget: SimulationBudget | undefined = undefined,
      scenario: 'success' | 'fail' | 'retry' = 'success',
    ) {
      const record = await cancellationStore.completeCancellation(run);
      await releaseReviewHold(pool, run);
      const mergeQueueCancellation = await mergeQueueActivities.cancelNativeMergeQueue(run);
      const existingSubagentExecution = await subagentExecutionStore.readRun(run);
      const cancelledSubagentExecution = existingSubagentExecution?.status === 'running'
        ? await subagentExecutionStore.cancelRun(
            run,
            `Run cancelled by ${record.actor} during ${step}; incomplete subagent children did not finish`,
          )
        : null;
      const childActualCostMicros = cancelledSubagentExecution?.children
        .reduce((sum, child) => sum + (child.actualCostMicros ?? 0), 0) ?? 0;
      const { rows: openReservations } = await pool.query<{ step_number: number; attempt: number; step: Step }>(
        `SELECT step_number, attempt, step FROM step_budget_reservations
         WHERE jira_key = $1 AND run = $2 AND status = 'reserved' ORDER BY step_number, attempt`,
        [run.jiraKey, run.run],
      );
      for (const reservation of openReservations) {
        const simulatedCostMicros = costForStep(budget, reservation.step, 'actual', scenario, 'failed');
        await budgetStore.settleStep({
          run, stepNumber: reservation.step_number, attempt: reservation.attempt, step: reservation.step, useModelCalls: true,
          supplementalCostMicros: reservation.step === 'implement' ? childActualCostMicros : undefined,
          actualCostMicros: reservation.step === 'implement'
            ? Math.max(simulatedCostMicros, childActualCostMicros)
            : simulatedCostMicros,
          terminalOutcome: 'failed',
        });
      }
      const mergeQueueCleanupDetail = ['dequeued', 'already-merged'].includes(mergeQueueCancellation.status)
        ? ` Native merge queue cleanup: ${mergeQueueCancellation.detail}`
        : '';
      const detail = `Run cancelled by ${record.actor} during ${step}; artifact cleanup preserved evidence `
        + `(${record.cleanup.cleanedCount ?? 0} cleaned, ${record.cleanup.markedCount ?? 0} marked).`
        + mergeQueueCleanupDetail;
      await recordCancellationOutcome(pool, run, index, step, detail);
      return record;
    },
    async claimPendingReviewNotices(run: RunIdentity) {
      return claimReviewNotices(pool, projectKeyFromJiraKey(run.jiraKey));
    },
    async confirmReviewNotice(noticeId: string) {
      await markReviewNoticeSent(pool, noticeId);
    },
    async cleanupFailedRunArtifacts(run: RunIdentity) {
      await releaseReviewHold(pool, run);
      return cancellationStore.cleanupFailedRun(run);
    },
    async evaluateClarity(run: RunIdentity, index: number, task?: SimulatedTaskInput) {
      await recordStart(pool, run, index, 'clarity-gate');
      const standards = resolvePlanningStandards(task?.project?.standardsOverrides);
      const assessment = assessTaskReadiness(task, standards);
      if (assessment.status === 'complete') {
        await recordOutcome(pool, run, index, 'succeeded', assessment.summary);
      }
      return { assessment, waiting: assessment.status === 'missing-information' };
    },
    async finishClarity(
      run: RunIdentity,
      index: number,
      assessment: ReadinessAssessment,
      outcome: DecisionOutcome,
    ) {
      const detail = outcome.action === 'grill'
        ? `Definition of Ready missing information resolved by grilling: ${outcome.reason ?? ''}`
        : 'Definition of Ready missing information accepted; starting as is.';
      await recordOutcome(pool, run, index, 'succeeded', detail);
      return { assessment, decision: outcome };
    },
    async failClarity(run: RunIdentity, index: number, detail: string) {
      await recordOutcome(pool, run, index, 'failed', detail);
    },
    async produceTaskPlan(
      run: RunIdentity,
      index: number,
      task: SimulatedTaskInput | undefined,
      planFixture: SimulatedPlanInput | undefined,
      clarity: { assessment: ReadinessAssessment; decision?: DecisionOutcome },
      requiredFiles?: string[],
      forceReplan = false,
      planRejectionReasons?: string[],
    ) {
      await recordStart(pool, run, index, 'plan');
      const activity = currentActivityContext();
      const cancellationSignal = activity?.cancellationSignal;
      const baseStandards = clarity.assessment.standards;
      const resolution: ClarityResolution = {
        action: clarity.decision?.action === 'grill' || clarity.decision?.action === 'start-as-is'
          ? clarity.decision.action
          : null,
        answer: clarity.decision?.action === 'grill' ? clarity.decision.reason ?? null : null,
      };
      let pinnedPlanner: PinnedAgentExecution | undefined;
      let plannerAgent: AgentProvider = 'claude-code';
      if (plannerConfig.command) {
        try {
          pinnedPlanner = await resolvePinnedAgentExecution(pool, run, 'planner', { ...process.env, ...plannerConfig.env }, task, index);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          await recordOutcome(pool, run, index, 'failed', detail);
          throw ApplicationFailure.nonRetryable(detail, 'PlannerAssignmentInvalid');
        }
        plannerAgent = pinnedPlanner.agent;
      }
      const pinnedMemory = await memoryConsolidationActivities.readRunMemoryContextPin(run);
      const memoryInstructions = pinnedMemory && pinnedMemory.effectiveEntries.length > 0
        ? pinnedMemory.effectiveEntries.map(
          (entry) => `[${entry.scope}/${entry.changeKind} ${entry.targetPath} v${entry.version}] ${entry.title}: ${entry.lesson}`,
        )
        : [];
      const standards = memoryInstructions.length > 0
        ? {
          ...baseStandards,
          plannerInstructions: [...baseStandards.plannerInstructions, ...memoryInstructions],
        }
        : baseStandards;
      const stored = forceReplan ? null : await planStore.readPlan(run);
      if (stored) {
        if (stored.plannerMode === 'acp') await assertNativePlanRiskScope(run, index, stored.plan.intendedFiles, 'planner');
        if (stored.plannerMode === 'acp' && plannerConfig.cwd) {
          await writeTaskPlanArtifacts(plannerConfig.cwd, run.jiraKey, stored.plan, cancellationSignal);
        }
        const { outcome: reassessment } = await triageRunner.runPlanReassessment(run, { subtasks: stored.plan.subtasks });
        return { record: stored, reassessment } satisfies ProducedTaskPlan;
      }
      const input = {
        jiraKey: run.jiraKey,
        task,
        standards,
        clarity: resolution,
        planFixture,
        requiredFiles,
        ...(planRejectionReasons?.length ? { planRejectionReasons } : {}),
      };
      let plan;
      let plannerMode: 'acp' | 'simulated' = 'simulated';
      let planSkills: Awaited<ReturnType<typeof createRunSkillRecorder>> | undefined;
      try {
        if (plannerConfig.command) {
          if (!pinnedPlanner) {
            throw new Error('Pinned planner execution was not resolved');
          }
          const skills = planSkills = await createRunSkillRecorder(pool, {
            run, index, step: 'plan', roleVersion: pinnedPlanner.roleContractVersion,
            revision: JSON.stringify(input), model: pinnedPlanner.model, provider: pinnedPlanner.agent,
          });
          const heartbeats = setInterval(() => activity?.heartbeat('Claude Code planning'), 1_000);
          heartbeats.unref();
          try {
            plan = (await runClaudeCodePlanner({
              command: pinnedPlanner.command,
              args: pinnedPlanner.args,
              cwd: plannerConfig.cwd ?? process.cwd(),
              env: pinnedPlanner.env,
              jiraKey: run.jiraKey,
              prompt: createClaudePlannerPrompt({ ...input, skillsVersion: skills.skillsVersion }),
              beforePrompt: () => skills.invoked('plan'),
              model: pinnedPlanner.model,
              costModel: pinnedPlanner.costModel,
              costBillingMode: pinnedPlanner.costBillingMode,
              capacityAccount: pinnedPlanner.capacityAccount,
              modelConfigId: pinnedPlanner.modelConfigId,
              modelSelectionMode: pinnedPlanner.agent === 'codex' ? 'exact' : 'family',
              roleContractVersion: pinnedPlanner.roleContractVersion,
              reservedCostMicros: pinnedPlanner.reservedCostMicros,
              authorize: pinnedPlanner.authorize,
              toolPermissionPolicy: createRunToolPermissionPolicy(pool, run, index),
              cancellationSignal,
            })).output;
          } finally {
            clearInterval(heartbeats);
          }
          plannerMode = 'acp';
        } else {
          plan = createTaskPlan(input);
        }
        plan = assertTaskPlanUsesRequiredFiles(assertPlanUsesStandards(plan, standards), requiredFiles);
      } catch (error) {
        planSkills?.verified('plan', false);
        if (error instanceof PlannerCancelledError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        await recordOutcome(pool, run, index, 'failed', `Claude Code planning failed: ${message.slice(0, 500)}`);
        if (error instanceof ApplicationFailure && error.type === 'ProviderCapacityHeld') throw error;
        throw ApplicationFailure.nonRetryable(`Claude Code planning failed: ${message}`, 'PlannerOutputInvalid');
      }
      if (plannerMode === 'acp') await assertNativePlanRiskScope(run, index, plan.intendedFiles, 'planner');
      if (plannerMode === 'acp' && plannerConfig.cwd) {
        throwIfPlannerCancelled(cancellationSignal);
        await writeTaskPlanArtifacts(plannerConfig.cwd, run.jiraKey, plan, cancellationSignal);
      }
      throwIfPlannerCancelled(cancellationSignal);
      const record = await planStore.savePlan(run, {
        plan,
        plannerAgent,
        plannerMode,
        appliedStandards: standards,
        clarity: {
          status: clarity.assessment.status,
          action: resolution.action,
          answer: resolution.answer,
        },
      }, forceReplan ? { overwrite: true } : undefined);
      if (record.plannerMode === 'acp' && record.planSha256 !== taskPlanSha256(plan)) await assertNativePlanRiskScope(run, index, record.plan.intendedFiles, 'planner');
      if (plannerMode === 'acp' && plannerConfig.cwd && record.planSha256 !== taskPlanSha256(plan)) {
        await writeTaskPlanArtifacts(plannerConfig.cwd, run.jiraKey, record.plan, cancellationSignal);
      }
      const { outcome: reassessment } = await triageRunner.runPlanReassessment(run, { subtasks: record.plan.subtasks });
      planSkills?.verified('plan', true);
      return { record, reassessment } satisfies ProducedTaskPlan;
    },
    async failTaskPlan(run: RunIdentity, index: number, detail: string) {
      await recordOutcome(pool, run, index, 'failed', detail);
    },
    async implementNativeChange(
      run: RunIdentity,
      index: number,
      task: SimulatedTaskInput | undefined,
      produced: ProducedTaskPlan,
      dependencyApproval?: DecisionOutcome,
      forceReimplement = false,
      prerequisiteContext?: { supervisor?: string },
    ): Promise<NativeImplementationResult | { status: 'unavailable' }> {
      const command = implementationConfig.command;
      if (!command) return { status: 'unavailable' };
      const resolvedDelivery = await projectDelivery.resolveDelivery(run, {
        operation: 'write',
        expectedRepository: task?.project?.repository,
        repositoryPath: implementationConfig.repositoryPath,
        workspaceRoot: implementationConfig.workspaceRoot,
        baseBranch: implementationConfig.github?.baseBranch,
        apiUrl: implementationConfig.github?.apiUrl,
        pushRemote: implementationConfig.github?.pushRemote,
        environmentFile: implementationConfig.environmentFile,
        protectedBranches: implementationConfig.protectedBranches,
      });
      const repositoryPath = resolvedDelivery?.repositoryPath ?? implementationConfig.repositoryPath;
      const workspaceRoot = resolvedDelivery?.workspaceRoot ?? implementationConfig.workspaceRoot;
      const github = resolvedDelivery?.github ?? implementationConfig.github;
      const environmentFile = resolvedDelivery?.environmentFile ?? implementationConfig.environmentFile;
      const protectedBranches = resolvedDelivery?.protectedBranches ?? implementationConfig.protectedBranches;
      const credentialScope = resolvedDelivery
        ? {
            projectKey: resolvedDelivery.scope.projectKey,
            credentialNamespace: resolvedDelivery.scope.credentialNamespace,
            repository: resolvedDelivery.scope.repository,
          }
        : undefined;
      if (!repositoryPath || !workspaceRoot || !github) return { status: 'unavailable' };
      let pinnedImplementer: PinnedAgentExecution;
      try {
        pinnedImplementer = await resolvePinnedAgentExecution(pool, run, 'implementer', { ...process.env, ...implementationConfig.env }, task, index);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        await recordStart(pool, run, index, 'implement', false);
        await recordOutcome(pool, run, index, 'failed', detail, false);
        throw ApplicationFailure.nonRetryable(detail, 'ImplementerAssignmentInvalid');
      }
      await recordStart(pool, run, index, 'implement', false);
      await assertNativePlanRiskScope(run, index, produced.record.plan.intendedFiles, 'implementer');
      const stored = await implementationStore.read(run);
      const existing = !forceReimplement && stored && stored.planSha256 === produced.record.planSha256
        ? stored
        : null;
      const resetWorkspace = Boolean(stored && !existing) || forceReimplement;
      if (stored && !existing) {
        await implementationStore.save(run, {
          status: 'in-progress',
          planSha256: produced.record.planSha256,
          baseRef: null,
          branch: null,
          detail: 'Reset native implementation state for replanned Task plan',
          checkpoints: {},
          dependency: {},
          modelUsage: {},
          pullRequest: null,
        });
      }
      const activity = currentActivityContext();
      const heartbeats = setInterval(() => activity?.heartbeat('Claude Code implementation'), 1_000);
      heartbeats.unref();
      try {
        const skills = await createRunSkillRecorder(pool, {
          run, index, step: 'implement', roleVersion: pinnedImplementer.roleContractVersion,
          revision: produced.record.planSha256, provider: pinnedImplementer.agent, model: pinnedImplementer.model,
        });
        const result = await runNativeImplementation({
          run,
          skillsVersion: skills.skillsVersion,
          beforeSkillPrompt: skills.invoked,
          afterSkillVerification: skills.verified,
          task,
          plan: produced.record,
          resetWorkspace,
          acp: {
            command: pinnedImplementer.command,
            args: pinnedImplementer.args,
            env: pinnedImplementer.env,
            model: pinnedImplementer.model,
            costModel: pinnedImplementer.costModel,
            costBillingMode: pinnedImplementer.costBillingMode,
            capacityAccount: pinnedImplementer.capacityAccount,
            modelConfigId: pinnedImplementer.modelConfigId,
            modelSelectionMode: pinnedImplementer.agent === 'codex' ? 'exact' : 'family',
            roleContractVersion: pinnedImplementer.roleContractVersion,
            reservedCostMicros: pinnedImplementer.reservedCostMicros,
            modelProvider: pinnedImplementer.modelProvider,
            authorize: pinnedImplementer.authorize,
            toolPermissionPolicy: createRunToolPermissionPolicy(pool, run, index),
          },
          repositoryPath,
          workspaceRoot,
          ref: implementationConfig.ref,
          environmentFile,
          protectedBranches,
          github,
          evidenceBaseUrl: implementationConfig.evidenceBaseUrl,
          credentialBrokerCommand: implementationConfig.credentialBrokerCommand,
          credentialScope,
          projectDelivery,
          dependencyApproval,
          agentTaskProposalsEnabled: Boolean(agentTaskProposalConfig.jira && agentTaskProposalConfig.slack),
          buildPrerequisiteProposalsEnabled: prerequisiteContext !== undefined,
          cancellationSignal: activity?.cancellationSignal,
          resume: existing ? {
            branch: existing.branch,
            baseRef: existing.baseRef,
            checkpoints: existing.checkpoints,
            dependency: existing.dependency,
            modelUsage: existing.modelUsage,
            pullRequest: existing.pullRequest,
          } : undefined,
        }, {
          artifactRegistrar: async (artifact) => {
            await cancellationStore.registerRunArtifact(artifact.run, artifact.artifactType, artifact.artifactKey, artifact.detail);
          },
          onCheckpoint: async (checkpoint, state) => {
            const latest = await implementationStore.read(run);
            await implementationStore.save(run, {
              status: 'in-progress',
              planSha256: produced.record.planSha256,
              baseRef: state.baseRef,
              branch: state.branch,
              detail: `${checkpoint.phase} TDD checkpoint recorded: ${checkpoint.status}`,
              checkpoints: state.checkpoints,
              dependency: {},
              modelUsage: { ...(latest?.modelUsage ?? {}), ...state.modelUsage },
              pullRequest: latest?.pullRequest ?? null,
            });
          },
          ...(implementationConfig.verificationRunner ? { verificationRunner: implementationConfig.verificationRunner } : {}),
        });
        if (result.status === 'succeeded') {
          await cancellationStore.registerRunArtifact(run, 'branch', result.branch, { commitSha: result.commitSha });
          if (result.pullRequest) {
            await cancellationStore.registerRunArtifact(run, 'pull-request', result.pullRequest.url, {
              number: result.pullRequest.number,
              title: result.pullRequest.title,
            });
          }
        }
        await implementationStore.save(run, {
          status: result.status,
          planSha256: produced.record.planSha256,
          baseRef: result.baseRef,
          branch: result.branch,
          detail: result.detail,
          checkpoints: result.checkpoints,
          dependency: result.dependency,
          modelUsage: result.modelUsage,
          pullRequest: result.pullRequest,
        });
        if (result.status === 'succeeded') await recordOutcome(pool, run, index, 'succeeded', result.detail, false);
        if (result.status === 'rejected') await recordOutcome(pool, run, index, 'rejected', result.detail, false);
        return result;
      } catch (error) {
        if (error instanceof ImplementerCancelledError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        let detail = `Native implementation failed: ${message.slice(0, 500)}`;
        if (error instanceof BuildPrerequisiteBlocked) {
          detail = await handleBuildPrerequisite(run, error.fingerprint, prerequisiteContext?.supervisor,
            'implement', index, activity?.cancellationSignal);
        }
        const latest = await implementationStore.read(run).catch(() => null);
        await implementationStore.save(run, {
          status: 'failed',
          planSha256: produced.record.planSha256,
          baseRef: latest?.baseRef ?? existing?.baseRef ?? null,
          branch: latest?.branch ?? existing?.branch ?? null,
          detail,
          checkpoints: latest?.checkpoints ?? existing?.checkpoints ?? {},
          dependency: latest?.dependency ?? existing?.dependency ?? {},
          modelUsage: latest?.modelUsage ?? existing?.modelUsage ?? {},
          pullRequest: latest?.pullRequest ?? existing?.pullRequest ?? null,
        }).catch(() => undefined);
        await recordOutcome(pool, run, index, 'failed', detail, false);
        if (error instanceof ApplicationFailure && error.type === 'ProviderCapacityHeld') throw error;
        throw ApplicationFailure.nonRetryable(detail, error instanceof BuildPrerequisiteBlocked ? 'BuildPrerequisiteBlocked' : 'NativeImplementationFailed');
      } finally {
        clearInterval(heartbeats);
      }
    },
    async failNativeImplementation(run: RunIdentity, index: number, detail: string) {
      const latest = await implementationStore.read(run);
      if (latest) {
        await implementationStore.save(run, {
          status: 'failed',
          planSha256: latest.planSha256,
          baseRef: latest.baseRef,
          branch: latest.branch,
          detail,
          checkpoints: latest.checkpoints,
          dependency: latest.dependency,
          modelUsage: latest.modelUsage,
          pullRequest: latest.pullRequest,
        });
      }
      await recordOutcome(pool, run, index, 'failed', detail, false);
    },
    async finishTaskPlan(
      run: RunIdentity,
      index: number,
      produced: ProducedTaskPlan,
      approval?: DecisionOutcome,
    ) {
      const approvalText = approval
        ? approval.action === 'approve'
          ? ` Risk-labelled plan approved by ${approval.actor}.`
          : ` Risk-labelled plan rejected by ${approval.actor}: ${approval.reason ?? ''}`
        : '';
      const detail = `Claude Code plan stored (${produced.record.planSha256.slice(0, 12)}); execution mode reassessed to ${produced.reassessment.mode}.${approvalText}`;
      await recordOutcome(pool, run, index, approval?.action === 'reject' ? 'rejected' : 'succeeded', detail);
    },
    async prepareNativeProviderFallback(run:RunIdentity,proof:FallbackDenialProof,evidenceUrl:string){return prepareProviderFallback(pool,run,proof,evidenceUrl);},
    async applyNativeProviderFallback(run:RunIdentity,proof:FallbackDenialProof){return applyProviderFallback(pool,run,proof);},
    async reserveStepBudget(run: RunIdentity, index: number, step: Step, budget?: SimulationBudget, attempt?: number) {
      const configuredStep = budget?.steps?.find((item) => item.step === step);
      // Native model work reserves using the verified price for its already-pinned assignment.
      // No model is enabled or selected here; unverified/missing prices keep the preexisting
      // budget reservation amount as the conservative fallback, never claim an actual charge.
      const roles = step === 'plan' && plannerConfig.command ? ['planner']
        : implementationConfig.command && (step === 'implement' || step === 'verify') ? ['implementer']
        : implementationConfig.command && step === 'independent-review' ? ['implementer', 'reviewer'] : [];
      let estimatedBudget = budget;
      let modelPrice: {inputMicrosPerMillionTokens: number; outputMicrosPerMillionTokens: number} | undefined;
      if (roles.length && !budget?.price) {
        const prices = await pool.query<{input_rate: string | null; output_rate: string | null}>(
          `SELECT MAX(model.input_price_micro_usd_per_million) AS input_rate, MAX(model.output_price_micro_usd_per_million) AS output_rate
             FROM effective_run_agent_assignment_pins pin JOIN provider_routing_models model
               ON model.provider = pin.model_provider AND model.model = pin.model AND model.adapter = pin.agent
            WHERE pin.jira_key = $1 AND pin.run = $2 AND pin.role = ANY($3::text[]) AND model.pricing_verified
              AND model.pricing_verified_at IS NOT NULL`, [run.jiraKey, run.run, roles],
        );
        const price = prices.rows[0];
        if (price?.input_rate != null && price.output_rate != null) {
          modelPrice = {inputMicrosPerMillionTokens: Number(price.input_rate), outputMicrosPerMillionTokens: Number(price.output_rate)};
          estimatedBudget = {...budget, price: modelPrice};
        }
      }
      return runBudgetActivity(() => budgetStore.reserveStep({
        run, stepNumber: index, attempt, step, budget,
        estimatedCostMicros: costForStep(estimatedBudget, step, 'estimate'),
        reservedCostMicros: reservationCostForStep(estimatedBudget, step),
        billingMode: configuredStep?.billingMode ?? budget?.billingMode,
        inputPriceMicrosPerMillionTokens: modelPrice?.inputMicrosPerMillionTokens,
        outputPriceMicrosPerMillionTokens: modelPrice?.outputMicrosPerMillionTokens,
        stepCeilingMicros: budget?.stepCeilingMicros,
      }));
    },
    async settleStepBudget(
      run: RunIdentity, index: number, step: Step, budget: SimulationBudget | undefined,
      scenario: NonNullable<Simulation['scenario']>, terminalOutcome: 'succeeded' | 'failed',
      minimumActualCostMicros?: number,
      attempt?: number,
    ) {
      const simulatedCostMicros = costForStep(budget, step, 'actual', scenario, terminalOutcome);
      return runBudgetActivity(() => budgetStore.settleStep({
        run, stepNumber: index, attempt, step, terminalOutcome, useModelCalls: true, supplementalCostMicros: minimumActualCostMicros,
        actualCostMicros: Math.max(simulatedCostMicros, minimumActualCostMicros ?? 0),
      }));
    },
    async recordTaskBudgetDecision(
      run: RunIdentity, index: number, outcome: DecisionOutcome, increaseMicros: number, budget?: SimulationBudget,
    ) {
      return runBudgetActivity(() => budgetStore.recordTaskBudgetDecision({
        jiraKey: run.jiraKey, run: run.run, stepNumber: index, actor: outcome.actor,
        action: outcome.action === 'approve' ? 'approve-increase' : 'refuse-increase',
        increaseMicros, reason: outcome.reason, decisionId: `${run.executionId}/${outcome.gate}/${outcome.revision}`,
        decidedAt: outcome.decidedAt, budget,
      }));
    },
    async recordUnstartedStepFailure(run: RunIdentity, index: number, step: Step, detail: string) {
      await recordUnstartedFailure(pool, run, index, step, detail);
    },
    async startScheduledRun(run: RunIdentity, leaseToken: string) {
      const store = pgTaskSchedulerStore(pool);
      if (await store.markStarted(run, leaseToken, run.executionId)) return;
      const task = await store.readTask(run);
      if (task?.status === 'running' && task.executionId === run.executionId && task.leaseToken === leaseToken) return;
      throw ApplicationFailure.nonRetryable('Scheduled Task lease is stale or missing', 'SchedulerLeaseStale');
    },
    async claimScheduledPlanFiles(run: RunIdentity, leaseToken: string, plannedFiles: string[], planRevision: string) {
      try {
        return await pgTaskSchedulerStore(pool).claimPlanFiles(run, leaseToken, { plannedFiles, planRevision });
      } catch (error) {
        if (error instanceof Error && /lease is stale or missing/i.test(error.message)) {
          throw ApplicationFailure.nonRetryable(error.message, 'SchedulerLeaseStale');
        }
        throw error;
      }
    },
    async finishScheduledRun(run: RunIdentity, leaseToken: string, outcome: SchedulerTerminalOutcome, reason?: string) {
      await pgTaskSchedulerStore(pool).finishLease(run, leaseToken, outcome, reason);
    },
    async recordHumanDecisionRequest(run: RunIdentity, request: DecisionRequest) {
      const decisionRound = request.decisionRound ?? 1;
      if (!request.gate.trim() || request.gate.length > 100 || !request.revision.trim() || request.revision.length > 300
        || !Number.isInteger(decisionRound) || decisionRound < 1) {
        throw ApplicationFailure.nonRetryable('Human decision request evidence is invalid', 'HumanDecisionRequestInvalid');
      }
      const evidence = URL.parse(request.evidenceUrl);
      // A request is evidence for authorized operators, but avoid storing
      // credential-bearing URLs or query tokens in the append-only metadata.
      const safeEvidence = evidence && !evidence.username && !evidence.password
        && !evidence.search && !evidence.hash && ['https:', 'http:'].includes(evidence.protocol)
        && evidence.href.length <= 2000 ? evidence.href : null;
      await pool.query(
        `INSERT INTO human_decision_requests
         (jira_key, run, execution_id, gate, revision, decision_round, workflow_id, reason, evidence_url, actions)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT DO NOTHING`,
        [run.jiraKey, run.run, run.executionId, request.gate, request.revision, decisionRound,
          run.workflowId, request.reason.slice(0, 2000), safeEvidence, request.actions],
      );
    },
    async startSimulatedDecision(run: RunIdentity, index: number) {
      await recordStart(pool, run, index, 'human-approval');
    },
    async finishSimulatedDecision(run: RunIdentity, index: number, outcome: DecisionOutcome) {
      await recordOutcome(pool, run, index, outcome.action === 'reject' ? 'rejected' : 'succeeded', `Simulated decision: ${outcome.action}`);
    },
    async processAgentTaskProposals(
      run: RunIdentity,
      agentTaskProposals: NonNullable<Simulation['agentTaskProposals']>,
      supervisor?: string,
    ) {
      if (!agentTaskProposals.length) return { results: [] };
      const creationConfigured = Boolean(agentTaskProposalConfig.jira && agentTaskProposalConfig.slack);
      const creationPartiallyConfigured = Boolean(agentTaskProposalConfig.jira) !== Boolean(agentTaskProposalConfig.slack);
      const effectiveProposals = creationConfigured || creationPartiallyConfigured
        ? agentTaskProposals
        : agentTaskProposals.filter((proposal) => !(creatableAgentTaskKinds as readonly string[]).includes(proposal.kind));
      if (!effectiveProposals.length) return { results: [] };
      const needsExternalTask = effectiveProposals.some((proposal) => (creatableAgentTaskKinds as readonly string[]).includes(proposal.kind));
      if (needsExternalTask && (!agentTaskProposalConfig.jira || !agentTaskProposalConfig.slack)) {
        throw ApplicationFailure.nonRetryable(
          'Agent Task proposals are present, but Jira proposal creation and Slack notification are not configured',
          'AgentTaskProposalConfigurationMissing',
        );
      }
      if (needsExternalTask && !supervisor) {
        throw ApplicationFailure.nonRetryable(
          'Agent Task proposals are present, but no supervisor is configured for Slack activation',
          'AgentTaskProposalSupervisorMissing',
        );
      }
      const activity = currentActivityContext();
      const heartbeat = activity ? setInterval(() => activity.heartbeat(), 5000) : null;
      heartbeat?.unref();
      try {
        return await processAgentTaskProposalRecords(run, effectiveProposals, {
          store: pgAgentTaskProposalStore(pool),
          jira: agentTaskProposalConfig.jira ? createJiraAgentTaskClient(agentTaskProposalConfig.jira) : {
            async searchSimilar() { throw new Error('Jira proposals are not configured'); },
            async createProposal() { throw new Error('Jira proposals are not configured'); },
            async ensureProposalState() { throw new Error('Jira proposals are not configured'); },
          },
          notifier: agentTaskProposalConfig.slack ? createAgentTaskProposalNotifier(agentTaskProposalConfig.slack) : {
            async notify() { throw new Error('Slack proposal notifications are not configured'); },
          },
          supervisor: supervisor ?? '',
        });
      } finally {
        if (heartbeat) clearInterval(heartbeat);
      }
    },
    async simulateStep(
      run: RunIdentity,
      index: number,
      step: Step,
      scenario: NonNullable<Simulation['scenario']>,
      task?: SimulatedTaskInput,
      plan?: SimulatedPlanInput,
      executionMode?: ExecutionModeDecision['mode'],
    ) {
      await recordStart(pool, run, index, step);
      const fail = step === 'implement' && scenario === 'fail';
      let detail = fail ? 'Simulated implementation failure' : simulatedOutcomes[step];
      if (!fail && step === 'independent-review' && executionMode) {
        detail = `${detail}; final independent review in ${executionMode} execution is mandatory before any PR decision`;
      }
      let triageOutcome: TriageOutcome | undefined;
      if (!fail && step === 'triage') {
        try {
          const { outcome } = await triageRunner.runTriage(run, {
            jiraKey: run.jiraKey,
            title: task?.title ?? `Simulated Task ${run.jiraKey}`,
            description: task?.description,
            labels: task?.labels,
            workType: task?.workType ?? 'standard-feature',
            affectedPaths: task?.affectedPaths,
            estimatedFileCount: task?.estimatedFileCount,
            project: task?.project,
          });
          detail = outcome.summary;
          triageOutcome = outcome;
        } catch (error) {
          if (error instanceof TriageRoutingError) {
            await recordOutcome(pool, run, index, 'failed', error.outcome.summary);
            throw ApplicationFailure.nonRetryable(error.message, 'TriageRoutingBlocked');
          }
          throw error;
        }
      } else if (!fail && step === 'plan') {
        const { outcome } = await triageRunner.runPlanReassessment(
          run,
          plan ?? { subtasks: [{ id: 'subtask-1', files: ['src/simulated.ts'] }] },
        );
        const change = outcome.changed ? `changed from ${outcome.previousMode}` : 'unchanged';
        detail = `Simulated specification prepared; execution mode reassessed to ${outcome.mode} (${change})`;
      }
      await recordOutcome(pool, run, index, fail ? 'failed' : 'succeeded', detail);
      if (fail) throw ApplicationFailure.nonRetryable(detail, 'SimulationFailure');
      const context = currentActivityContext();
      if (step === 'implement' && scenario === 'retry' && context?.info.attempt === 1) {
        context.heartbeat();
        await context.sleep('30 seconds');
      }
      return { triageOutcome };
    },
    ...createPrApprovalActivities(pool, scopedImplementationConfig),
    ...createIndependentReviewActivities(pool, scopedImplementationConfig),
    ...createSubagentExecutionActivities(pool),
    ...createPostMergeActivities(pool, {
      github: implementationConfig.github,
      projectDelivery,
      evidenceBaseUrl: implementationConfig.evidenceBaseUrl,
      ...postMergeConfig,
    }),
    ...createDeploymentActivities(pool, {
      github: implementationConfig.github,
      evidenceBaseUrl: implementationConfig.evidenceBaseUrl,
      readPilot: postMergeConfig.readPilot,
      ...deploymentConfig,
    }),
    ...createRetroMemoryActivities(pool),
    consolidateMemoryOnTaskClose: memoryConsolidationActivities.consolidateMemoryOnTaskClose,
    pinRunMemoryContext: memoryConsolidationActivities.pinRunMemoryContext,
    ...createRunRecoveryActivities(pool),
  };
}
