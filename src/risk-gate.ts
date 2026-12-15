import type { DecisionOutcome } from './human-decision';
import type { TriageOutcome } from './triage';
import type { ExecutionMode } from './triage-rules';

export function planApprovalProblem(planSha256: string, approval: DecisionOutcome | undefined): string | null {
  if (!approval || approval.gate !== 'plan-approval' || approval.action !== 'approve') {
    return 'The risk-labelled Task has no approved current plan revision.';
  }
  if (approval.revision !== planSha256) {
    return 'The recorded plan approval does not match the current plan revision.';
  }
  return null;
}

export function testWriterRequired(triageOutcome: Pick<TriageOutcome, 'risk'> | undefined): boolean {
  return triageOutcome?.risk.requiresTestWriter === true;
}

export function nativeImplementationPermitted(
  mode: ExecutionMode | undefined,
  triageOutcome: Pick<TriageOutcome, 'risk'> | undefined,
): boolean {
  return mode === 'native' && triageOutcome?.risk.isRisky !== true;
}
