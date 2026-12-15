import type { RunIdentity } from './contracts';
import {
  runVerificationLoop,
  type CiCheckObservation,
  type RequiredVerificationCheck,
  type VerificationLoopRecord,
  type VerificationTarget,
} from './verification';

export const defaultRequiredVerificationChecks: RequiredVerificationCheck[] = [
  { name: 'test', kind: 'tests' },
  { name: 'lint', kind: 'lint' },
  { name: 'security', kind: 'security' },
];

function passingChecks(headSha: string): CiCheckObservation[] {
  return defaultRequiredVerificationChecks.map((check, index) => ({
    name: check.name,
    headSha,
    status: 'completed',
    conclusion: 'success',
    detail: `simulated ${check.kind} check passed`,
    url: `https://simulated.example.test/checks/${headSha}/${check.name}`,
    observedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
  }));
}

export function simulatedVerificationTarget(run: RunIdentity): VerificationTarget {
  const branch = `pc-erwin/${run.jiraKey.toLowerCase().replace(/[^a-z0-9]+/g, '-')}/run-${run.run}`;
  return {
    number: 10_000 + run.run,
    url: `https://simulated.example.test/pulls/${encodeURIComponent(run.jiraKey)}/${run.run}`,
    title: `Simulated verification PR for ${run.jiraKey}`,
    branch,
  };
}

export async function runSimulatedVerificationScenario(input: {
  run: RunIdentity;
  scenario: 'corrected' | 'persistent-failure';
  persist?: (record: VerificationLoopRecord) => Promise<void> | void;
  resume?: VerificationLoopRecord | null;
}): Promise<VerificationLoopRecord> {
  const target = simulatedVerificationTarget(input.run);
  const completedCorrections = input.resume?.rounds.filter((roundRecord) => roundRecord.correction).length ?? 0;
  let round = completedCorrections + 1;
  let headSha = `simulated-${input.run.jiraKey}-${input.run.run}-round-${completedCorrections + 1}`;
  const polls = new Map<string, number>();
  return await runVerificationLoop({
    target,
    baseEffort: 'medium',
    requiredChecks: defaultRequiredVerificationChecks,
    provider: {
      async getCurrentHeadSha() { return headSha; },
      async listChecks(currentHeadSha) {
        const poll = (polls.get(currentHeadSha) ?? 0) + 1;
        polls.set(currentHeadSha, poll);
        const staleFailure: CiCheckObservation = {
          name: 'security',
          headSha: `${currentHeadSha}-stale`,
          status: 'completed',
          conclusion: 'failure',
          detail: 'stale simulated security failure',
          url: 'https://simulated.example.test/checks/stale/security',
          observedAt: '2026-01-01T00:00:00.000Z',
        };
        return [staleFailure, ...passingChecks(currentHeadSha).map((check) => {
          if (input.scenario === 'corrected' && currentHeadSha.endsWith('round-1') && check.name === 'test') {
            return poll === 1
              ? { ...check, conclusion: 'timed_out', detail: 'simulated transient CI timeout' }
              : { ...check, conclusion: 'failure', detail: 'simulated test failure corrected by the implementer' };
          }
          if (input.scenario === 'persistent-failure' && check.name === 'lint') {
            return { ...check, conclusion: 'failure', detail: `simulated lint failure persists at ${currentHeadSha}` };
          }
          return check;
        })];
      },
    },
    corrector: async (request) => {
      round = request.round + 1;
      headSha = `simulated-${input.run.jiraKey}-${input.run.run}-round-${round}`;
      return {
        status: 'corrected',
        headSha,
        summary: `simulated implementer correction at ${request.effort} effort`,
      };
    },
    supervisor: {
      async surface() {
        // The simulated escalation is durable in verification_runs; no external supervisor is contacted.
      },
    },
    persist: input.persist,
    sleep: async () => {},
    maxCiAttempts: 3,
    resume: input.resume,
  });
}
