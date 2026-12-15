import { ApplicationFailure, Context } from '@temporalio/activity';
import type { Pool } from 'pg';
import type { RunIdentity, SimulatedPlanInput, SimulatedTaskInput, Simulation, SimulationBudget, Step } from './contracts';
import { recordCancellationOutcome, recordOutcome, recordStart, recordUnstartedFailure } from './events';
import type { DecisionOutcome } from './human-decision';
import { BudgetInputError, costForStep, reservationCostForStep } from './budget';
import { pgBudgetStore } from './budget-store';
import { TriageRoutingError } from './triage';
import { defaultStage1Bundle, type Stage1Bundle } from './triage-rules';
import { createTriageRunner, pgTriageStore } from './triage-store';
import { assessTaskReadiness, resolvePlanningStandards, type ReadinessAssessment } from './readiness';
import { assertPlanUsesStandards, claudePlannerPermitted, createClaudePlannerPrompt, createTaskPlan, taskPlanSha256, type ClarityResolution } from './planner';
import { pgTaskPlanStore, type TaskPlanRecord } from './planner-store';
import { pgCancellationStore } from './cancellation-store';
import {
  PlannerCancelledError,
  runClaudeCodePlanner,
  throwIfPlannerCancelled,
  writeTaskPlanArtifacts,
} from './claude-planner';
import type { ExecutionModeDecision, TriageOutcome } from './triage';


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

export interface ProducedTaskPlan {
  record: TaskPlanRecord;
  reassessment: ExecutionModeDecision;
}

export function createActivities(
  pool: Pool,
  getCurrentBundle: () => Stage1Bundle | Promise<Stage1Bundle> = () => defaultStage1Bundle(),
  plannerConfig: PlannerActivityConfig = {},
) {
  const triageRunner = createTriageRunner(pgTriageStore(pool), getCurrentBundle);
  const budgetStore = pgBudgetStore(pool);
  const planStore = pgTaskPlanStore(pool);
  const cancellationStore = pgCancellationStore(pool);
  return {
    async cleanupCancelledRun(
      run: RunIdentity,
      index: number,
      step: Step,
      budget: SimulationBudget | undefined = undefined,
      scenario: 'success' | 'fail' | 'retry' = 'success',
    ) {
      const { rows: openReservations } = await pool.query<{ step_number: number; step: Step }>(
        `SELECT step_number, step FROM step_budget_reservations
         WHERE jira_key = $1 AND run = $2 AND status = 'reserved' ORDER BY step_number`,
        [run.jiraKey, run.run],
      );
      for (const reservation of openReservations) {
        await budgetStore.settleStep({
          run, stepNumber: reservation.step_number, step: reservation.step,
          actualCostMicros: costForStep(budget, reservation.step, 'actual', scenario, 'failed'),
          terminalOutcome: 'failed',
        });
      }
      const record = await cancellationStore.completeCancellation(run);
      const detail = `Run cancelled by ${record.actor} during ${step}; artifact cleanup preserved evidence `
        + `(${record.cleanup.cleanedCount ?? 0} cleaned, ${record.cleanup.markedCount ?? 0} marked).`;
      await recordCancellationOutcome(pool, run, index, step, detail);
      return record;
    },
    async cleanupFailedRunArtifacts(run: RunIdentity) {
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
    ) {
      await recordStart(pool, run, index, 'plan');
      const activity = currentActivityContext();
      const cancellationSignal = activity?.cancellationSignal;
      const standards = clarity.assessment.standards;
      const resolution: ClarityResolution = {
        action: clarity.decision?.action === 'grill' || clarity.decision?.action === 'start-as-is'
          ? clarity.decision.action
          : null,
        answer: clarity.decision?.action === 'grill' ? clarity.decision.reason ?? null : null,
      };
      if (plannerConfig.command && !claudePlannerPermitted(task)) {
        const detail = "The project does not permit anthropic for Claude Code planning";
        await recordOutcome(pool, run, index, 'failed', detail);
        throw ApplicationFailure.nonRetryable(detail, 'PlannerProviderNotPermitted');
      }
      const stored = await planStore.readPlan(run);
      if (stored) {
        if (stored.plannerMode === 'acp' && plannerConfig.cwd) {
          await writeTaskPlanArtifacts(plannerConfig.cwd, run.jiraKey, stored.plan, cancellationSignal);
        }
        const { outcome: reassessment } = await triageRunner.runPlanReassessment(run, { subtasks: stored.plan.subtasks });
        return { record: stored, reassessment } satisfies ProducedTaskPlan;
      }
      const input = { jiraKey: run.jiraKey, task, standards, clarity: resolution, planFixture };
      let plan;
      let plannerMode: 'acp' | 'simulated' = 'simulated';
      try {
        if (plannerConfig.command) {
          const heartbeats = setInterval(() => activity?.heartbeat('Claude Code planning'), 1_000);
          heartbeats.unref();
          try {
            plan = (await runClaudeCodePlanner({
              command: plannerConfig.command,
              args: plannerConfig.args,
              cwd: plannerConfig.cwd ?? process.cwd(),
              env: plannerConfig.env ?? {},
              jiraKey: run.jiraKey,
              prompt: createClaudePlannerPrompt(input),
              cancellationSignal,
            })).output;
          } finally {
            clearInterval(heartbeats);
          }
          plannerMode = 'acp';
        } else {
          plan = createTaskPlan(input);
        }
        plan = assertPlanUsesStandards(plan, standards);
      } catch (error) {
        if (error instanceof PlannerCancelledError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        await recordOutcome(pool, run, index, 'failed', `Claude Code planning failed: ${message.slice(0, 500)}`);
        throw ApplicationFailure.nonRetryable(`Claude Code planning failed: ${message}`, 'PlannerOutputInvalid');
      }
      if (plannerMode === 'acp' && plannerConfig.cwd) {
        throwIfPlannerCancelled(cancellationSignal);
        await writeTaskPlanArtifacts(plannerConfig.cwd, run.jiraKey, plan, cancellationSignal);
      }
      throwIfPlannerCancelled(cancellationSignal);
      const record = await planStore.savePlan(run, {
        plan,
        plannerAgent: 'claude-code',
        plannerMode,
        appliedStandards: standards,
        clarity: {
          status: clarity.assessment.status,
          action: resolution.action,
          answer: resolution.answer,
        },
      });
      if (plannerMode === 'acp' && plannerConfig.cwd && record.planSha256 !== taskPlanSha256(plan)) {
        await writeTaskPlanArtifacts(plannerConfig.cwd, run.jiraKey, record.plan, cancellationSignal);
      }
      const { outcome: reassessment } = await triageRunner.runPlanReassessment(run, { subtasks: record.plan.subtasks });
      return { record, reassessment } satisfies ProducedTaskPlan;
    },
    async failTaskPlan(run: RunIdentity, index: number, detail: string) {
      await recordOutcome(pool, run, index, 'failed', detail);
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
    async reserveStepBudget(run: RunIdentity, index: number, step: Step, budget?: SimulationBudget) {
      return runBudgetActivity(() => budgetStore.reserveStep({
        run, stepNumber: index, step, budget,
        estimatedCostMicros: costForStep(budget, step, 'estimate'),
        reservedCostMicros: reservationCostForStep(budget, step),
      }));
    },
    async settleStepBudget(
      run: RunIdentity, index: number, step: Step, budget: SimulationBudget | undefined,
      scenario: NonNullable<Simulation['scenario']>, terminalOutcome: 'succeeded' | 'failed',
    ) {
      return runBudgetActivity(() => budgetStore.settleStep({
        run, stepNumber: index, step, terminalOutcome,
        actualCostMicros: costForStep(budget, step, 'actual', scenario, terminalOutcome),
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
    async startSimulatedDecision(run: RunIdentity, index: number) {
      await recordStart(pool, run, index, 'human-approval');
    },
    async finishSimulatedDecision(run: RunIdentity, index: number, outcome: DecisionOutcome) {
      await recordOutcome(pool, run, index, outcome.action === 'reject' ? 'rejected' : 'succeeded', `Simulated decision: ${outcome.action}`);
    },
    async simulateStep(
      run: RunIdentity,
      index: number,
      step: Step,
      scenario: NonNullable<Simulation['scenario']>,
      task?: SimulatedTaskInput,
      plan?: SimulatedPlanInput,
    ) {
      await recordStart(pool, run, index, step);
      const fail = step === 'implement' && scenario === 'fail';
      let detail = fail ? 'Simulated implementation failure' : simulatedOutcomes[step];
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
      const context = Context.current();
      if (step === 'implement' && scenario === 'retry' && context.info.attempt === 1) {
        context.heartbeat();
        await context.sleep('30 seconds');
      }
      return { triageOutcome };
    },
  };
}
