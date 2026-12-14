import { ApplicationFailure, Context } from '@temporalio/activity';
import type { Pool } from 'pg';
import type { RunIdentity, Simulation, Step } from './contracts';
import { recordOutcome, recordStart } from './events';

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

export function createActivities(pool: Pool) {
  return {
    async simulateStep(run: RunIdentity, index: number, step: Step, scenario: NonNullable<Simulation['scenario']>) {
      await recordStart(pool, run, index, step);
      const fail = step === 'implement' && scenario === 'fail';
      const detail = fail ? 'Simulated implementation failure' : simulatedOutcomes[step];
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
