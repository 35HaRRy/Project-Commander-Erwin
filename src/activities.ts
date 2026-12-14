import { ApplicationFailure, Context } from '@temporalio/activity';
import type { Pool } from 'pg';
import type { RunIdentity, SimulatedPlanInput, SimulatedTaskInput, Simulation, Step } from './contracts';
import { recordOutcome, recordStart } from './events';
import type { DecisionOutcome } from './human-decision';
import { TriageRoutingError } from './triage';
import { defaultStage1Bundle, type Stage1Bundle } from './triage-rules';
import { createTriageRunner, pgTriageStore } from './triage-store';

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
  return {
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
