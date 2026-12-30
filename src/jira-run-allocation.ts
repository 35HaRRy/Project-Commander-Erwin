import { isRunNumber } from './jira-webhook';

export interface JiraAllocationEvidence {
  latestRun: number;
  pendingReopen: { previousRun: number; allocatedRun: number } | null;
  connectedAt: string | null;
  readyTransitionAt: string | null;
  triggerLabel: string | null;
  projectReady: boolean;
  existingNumberedWork: boolean;
  backlogApproved?: boolean;
}

export interface JiraAllocationIssue {
  status: string;
  labels: string[];
  run: unknown;
  createdAt: string | null;
}

export type JiraAllocationDecision =
  | { action: 'use'; run: number; write: boolean }
  | { action: 'skip'; reason: string };

function after(value: string | null, boundary: string | null): boolean {
  return Boolean(value && boundary && Date.parse(value) > Date.parse(boundary));
}

/** Never infer a new Run from invalid Jira data or from a stale terminal Run. */
export function chooseJiraIntakeRun(issue: JiraAllocationIssue, evidence: JiraAllocationEvidence): JiraAllocationDecision {
  const skip = (reason: string): JiraAllocationDecision => ({ action: 'skip', reason });
  if (!evidence.projectReady || issue.status !== 'Ready' || issue.labels.includes('disengaged')) {
    return skip('Task is not Ready and eligible for intake');
  }
  if (evidence.triggerLabel && !issue.labels.includes(evidence.triggerLabel)) {
    return skip('Task lacks the configured trigger label');
  }
  const blank = issue.run === null || issue.run === undefined;
  if (!blank && !isRunNumber(issue.run)) return skip('Invalid Jira Run field must be corrected by an operator');
  if (evidence.pendingReopen) {
    const { previousRun, allocatedRun } = evidence.pendingReopen;
    if (!isRunNumber(allocatedRun) || (!blank && issue.run !== previousRun && issue.run !== allocatedRun)) {
      return skip('Jira Run disagrees with the pending reopen allocation');
    }
    return { action: 'use', run: allocatedRun, write: issue.run !== allocatedRun };
  }
  const fresh = evidence.backlogApproved === true || after(issue.createdAt, evidence.connectedAt) || after(evidence.readyTransitionAt, evidence.connectedAt);
  if (isRunNumber(issue.run)) {
    if (evidence.existingNumberedWork || fresh) return { action: 'use', run: issue.run, write: false };
    return skip('Existing Ready backlog requires approval');
  }
  if (evidence.latestRun !== 0) return skip('Blank Run with existing Run history requires operator correction');
  if (!fresh) return skip('Existing Ready backlog requires approval');
  return { action: 'use', run: 1, write: true };
}
