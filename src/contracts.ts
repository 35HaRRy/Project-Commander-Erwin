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
export const verificationScenarios = ['corrected', 'persistent-failure'] as const;
export const taskQueue = 'simulated-lead';
export const jiraDeliverySignal = 'jiraDelivery';

export interface RunKey {
  jiraKey: string;
  run: number;
}

export interface PlanningStandardOverrides {
  requireAcceptanceCriteria?: boolean;
  requireAffectedPaths?: boolean;
  additionalSpecificationSections?: string[];
  additionalPlannerInstructions?: string[];
}

export interface SimulatedTaskInput {
  title?: string;
  description?: string;
  acceptanceCriteria?: string[];
  labels?: string[];
  workType?: string;
  affectedPaths?: string[];
  estimatedFileCount?: number;
  project?: {
    repository?: string;
    confidential?: boolean;
    permittedProviders?: string[];
    standardsOverrides?: PlanningStandardOverrides;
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

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface TokenPrice {
  inputMicrosPerMillionTokens: number;
  outputMicrosPerMillionTokens: number;
}

export interface StepBudgetUsage {
  step: Step;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  actualInputTokens?: number;
  actualOutputTokens?: number;
  billingMode?: 'subscription' | 'api';
}

export interface SimulationBudget {
  globalAccountId?: string;
  globalCeilingMicros?: number;
  projectAccountId?: string;
  projectCeilingMicros?: number;
  taskCeilingMicros?: number;
  stepCeilingMicros?: number;
  bufferPercent?: number;
  billingMode?: 'subscription' | 'api';
  price?: TokenPrice;
  steps?: StepBudgetUsage[];
  approvalEvidenceUrl?: string;
  approvalIncreaseMicros?: number;
}

export interface SimulatedVerificationInput {
  scenario: (typeof verificationScenarios)[number];
}


export interface AgentTaskProposalInput {
  kind: 'unrelated-finding' | 'split' | 'prerequisite' | 'review-follow-up' | 'rejection' | 'in-scope-work' | 'budget-extension';
  title: string;
  summary: string;
  evidenceUrl?: string;
}

export interface SimulationRecovery {
  enabled?: boolean;
  budgetBlockViaRecovery?: boolean;
  pauseOnFailure?: boolean;
  pauseAtStep?: Step;
}

export interface Simulation extends RunKey {
  scenario?: (typeof scenarios)[number];
  verification?: SimulatedVerificationInput;
  task?: SimulatedTaskInput;
  plan?: SimulatedPlanInput;
  decision?: DecisionRequest;
  budget?: SimulationBudget;
  subagent?: { transientFailureSubtaskId?: string };
  supervisor?: string;
  schedulerCapacity?: { leaseToken: string; plannedFiles?: string[] };
  agentTaskProposals?: AgentTaskProposalInput[];
  recovery?: SimulationRecovery;
}

export interface RunIdentity extends RunKey {
  workflowId: string;
  executionId: string;
}

export function workflowIdFor({ jiraKey, run }: RunKey): string {
  return `lead/${jiraKey}/${run}`;
}
