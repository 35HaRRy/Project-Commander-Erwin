import type { RunIdentity, RunKey } from './contracts';

export const decisionActions = ['approve', 'reject', 'grill', 'start-as-is'] as const;
export type DecisionAction = (typeof decisionActions)[number];
export const decisionUpdateName = 'submitHumanDecision';
export type DecisionChannel = 'slack' | 'dashboard' | 'api';

export interface DecisionRequest {
  gate: string;
  revision: string;
  decisionRound?: number;
  reason: string;
  evidenceUrl: string;
  actions: DecisionAction[];
}

export interface DecisionBinding extends RunKey {
  executionId: string;
  gate: string;
  revision: string;
  decisionRound?: number;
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
  verifiedByServer?: boolean;
  /** Stamped by the authenticated channel adapter, never a browser field. */
  channel?: DecisionChannel;
}

export interface DecisionOutcome {
  gate: string;
  revision: string;
  decisionRound?: number;
  actor: string;
  action: DecisionAction;
  reason?: string;
  decidedAt: string;
  channel?: DecisionChannel;
}

export type DecisionResult =
  | { status: 'accepted' | 'duplicate' | 'stale' | 'invalid'; current: DecisionOutcome | null }
  | { status: 'unauthorized' };

export function createDecisionGate(run: RunIdentity, request: DecisionRequest, supervisor: string, now: () => number) {
  let current: DecisionOutcome | null = null;
  return {
    current: () => current,
    submit(reply: DecisionReply): DecisionResult {
      if (!reply.verifiedByServer && reply.actor !== supervisor) return { status: 'unauthorized' };
      if (reply.jiraKey !== run.jiraKey || reply.run !== run.run || reply.executionId !== run.executionId
        || reply.gate !== request.gate || reply.revision !== request.revision
        || (reply.decisionRound ?? 1) !== (request.decisionRound ?? 1)) return { status: 'stale', current };
      if (current) return { status: 'duplicate', current };
      const reason = reply.reason?.trim();
      const reasonRequired = reply.action === 'reject' || reply.action === 'grill';
      const reasonLimit = reply.action === 'grill' ? 2000 : 500;
      if (!request.actions.includes(reply.action) || (reasonRequired && (!reason || reason.length > reasonLimit))) {
        return { status: 'invalid', current };
      }
      current = {
        gate: request.gate, revision: request.revision,
        ...(request.decisionRound !== undefined ? { decisionRound: request.decisionRound } : {}),
        actor: reply.actor, action: reply.action, decidedAt: new Date(now()).toISOString(),
        ...(reasonRequired && { reason }),
        ...(reply.verifiedByServer && reply.channel ? { channel: reply.channel } : {}),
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
