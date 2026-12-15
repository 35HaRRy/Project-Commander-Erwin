import type { DecisionRequest } from './human-decision';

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

export interface SimulatedTaskInput {
  title?: string;
  description?: string;
  labels?: string[];
  workType?: string;
  affectedPaths?: string[];
  estimatedFileCount?: number;
  project?: {
    confidential?: boolean;
    permittedProviders?: string[];
  };
}

export interface SimulatedPlanInput {
  subtasks: {
    id: string;
    files?: string[];
    module?: string;
    dependsOn?: string[];
    needsSeparateContext?: boolean;
  }[];
}

export interface Simulation extends RunKey {
  scenario?: (typeof scenarios)[number];
  task?: SimulatedTaskInput;
  plan?: SimulatedPlanInput;
  decision?: DecisionRequest;
}

export interface RunIdentity extends RunKey {
  workflowId: string;
  executionId: string;
}

export function workflowIdFor({ jiraKey, run }: RunKey): string {
  return `lead/${jiraKey}/${run}`;
}
