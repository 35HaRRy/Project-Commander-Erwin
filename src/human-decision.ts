import type { RunIdentity, RunKey } from './contracts';

export const decisionActions = ['approve', 'reject', 'grill', 'start-as-is'] as const;
export type DecisionAction = (typeof decisionActions)[number];
export const decisionUpdateName = 'submitHumanDecision';

export interface DecisionRequest {
  gate: string;
  revision: string;
  reason: string;
  evidenceUrl: string;
  actions: DecisionAction[];
}

export interface DecisionBinding extends RunKey {
  executionId: string;
  gate: string;
  revision: string;
}

export interface DecisionNotification {
  run: RunIdentity;
  request: DecisionRequest;
  supervisor: string;
  reminder: number;
}

export interface DecisionReply extends DecisionBinding {
  actor: string;
  action: DecisionAction;
  reason?: string;
}

export interface DecisionOutcome {
  gate: string;
  revision: string;
  actor: string;
  action: DecisionAction;
  reason?: string;
  decidedAt: string;
}

export type DecisionResult =
  | { status: 'accepted' | 'duplicate' | 'stale' | 'invalid'; current: DecisionOutcome | null }
  | { status: 'unauthorized' };

export function createDecisionGate(run: RunIdentity, request: DecisionRequest, supervisor: string, now: () => number) {
  let current: DecisionOutcome | null = null;
  return {
    current: () => current,
    submit(reply: DecisionReply): DecisionResult {
      if (reply.actor !== supervisor) return { status: 'unauthorized' };
      if (reply.jiraKey !== run.jiraKey || reply.run !== run.run || reply.executionId !== run.executionId
        || reply.gate !== request.gate || reply.revision !== request.revision) return { status: 'stale', current };
      if (current) return { status: 'duplicate', current };
      const reason = reply.reason?.trim();
      if (!request.actions.includes(reply.action) || (reply.action === 'reject' && (!reason || reason.length > 500))) {
        return { status: 'invalid', current };
      }
      current = {
        gate: request.gate, revision: request.revision,
        actor: reply.actor, action: reply.action, decidedAt: new Date(now()).toISOString(),
        ...(reply.action === 'reject' && { reason }),
      };
      return { status: 'accepted', current };
    },
  };
}

const dayMs = 24 * 60 * 60 * 1000;

export async function waitForDecision(
  gate: ReturnType<typeof createDecisionGate>,
  notify: (reminder: number) => void,
  wait: (timeoutMs: number) => Promise<boolean>,
  now: () => number,
): Promise<DecisionOutcome> {
  let deadline = now() + dayMs;
  for (let reminder = 0;; reminder++) {
    const outcome = gate.current();
    if (outcome) return outcome;
    notify(reminder);
    if (await wait(Math.max(1, deadline - now()))) {
      const outcome = gate.current();
      if (outcome) return outcome;
    }
    deadline += 7 * dayMs;
  }
}
