import { ApplicationFailure, Context } from '@temporalio/activity';
import type { Pool } from 'pg';
import type { RunIdentity, SimulatedPlanInput, SimulatedTaskInput, Simulation, SimulationBudget, Step } from './contracts';
import { recordOutcome, recordStart, recordUnstartedFailure } from './events';
import type { DecisionOutcome } from './human-decision';
import { BudgetInputError, costForStep, reservationCostForStep } from './budget';
import { pgBudgetStore } from './budget-store';
import { TriageRoutingError } from './triage';
import { defaultStage1Bundle, type Stage1Bundle } from './triage-rules';
import { createTriageRunner, pgTriageStore } from './triage-store';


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

export function createActivities(
  pool: Pool,
  getCurrentBundle: () => Stage1Bundle | Promise<Stage1Bundle> = () => defaultStage1Bundle(),
) {
  const triageRunner = createTriageRunner(pgTriageStore(pool), getCurrentBundle);
  const budgetStore = pgBudgetStore(pool);
  return {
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
      await recordOutcome(pool, run, index, 'succeeded', `Simulated decision: ${outcome.action}`);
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
    },
  };
}
