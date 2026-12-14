export const steps = [
  'intake',
  'triage',
  'clarity-gate',
  'plan',
  'implement',
  'verify',
  'independent-review',
  'human-approval',
  'merge-and-deploy',
  'post-merge',
  'close',
] as const;

export type Step = (typeof steps)[number];
export const scenarios = ['success', 'fail', 'retry'] as const;
export const taskQueue = 'simulated-lead';
export const jiraDeliverySignal = 'jiraDelivery';

export interface RunKey {
  jiraKey: string;
  run: number;
}

export interface Simulation extends RunKey {
  scenario?: (typeof scenarios)[number];
}

export interface RunIdentity extends RunKey {
  workflowId: string;
  executionId: string;
}

export function workflowIdFor({ jiraKey, run }: RunKey): string {
  return `lead/${jiraKey}/${run}`;
}
