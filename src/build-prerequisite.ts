import { createHash } from 'node:crypto';
import type { IsolatedBuildReport } from './isolated-build';
import type { AgentTaskProposalInput, RunIdentity } from './contracts';

/**
 * Build output is untrusted. Recognize only an explicit prerequisite diagnostic
 * from a completed unsuccessful isolated command (not a test failure, timeout,
 * credential, isolation, policy or resource failure). Nothing from the output
 * leaves the worker other than a hash. The caller must reproduce it at the
 * same clean checkpoint before making an inactive proposal.
 */
export function reportedBuildPrerequisite(report: IsolatedBuildReport): string | undefined {
  if (report.status !== 'failed' || !report.failure || !report.workspace.head
    || !report.evidence.sha256 || (report.evidence.summary.testsFailed ?? 0) > 0
    || (report.evidence.summary.testsPassed ?? 0) > 0) return;
  const failed = report.steps.filter(step => step.status === 'failed');
  if (failed.length !== 1 || failed[0].timedOut || !failed[0].exitCode
    || failed[0].phase !== report.failure.step || report.prerequisites.length !== 1
    || report.prerequisites[0].code !== 'build-prerequisite') return;
  const detail = report.prerequisites[0].detail.trim().replace(/\s+/g, ' ').toLowerCase();
  if (!detail || detail.length > 1000) return;
  return createHash('sha256').update('isolated-build-prerequisite:v1\n')
    .update(report.run.jiraKey).update('\n').update(failed[0].phase).update('\n').update(detail).digest('hex');
}

export function confirmedBuildPrerequisiteProposal(run: RunIdentity, fingerprint: string): AgentTaskProposalInput {
  if (!/^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$/.test(run.jiraKey) || !/^[a-f0-9]{64}$/.test(fingerprint)) {
    throw new Error('Invalid confirmed prerequisite identity');
  }
  return {
    kind: 'prerequisite',
    title: `Resolve isolated build prerequisite for ${run.jiraKey} (${fingerprint.slice(0, 16)})`,
    summary: `The isolated verification for source Task ${run.jiraKey} repeatedly reported the same missing prerequisite at an unchanged checkpoint. Diagnostic fingerprint: ${fingerprint}. Review the source Task's private build evidence before deciding what change is needed. The affected step remains blocked; this proposal cannot activate itself.`,
  };
}


export interface BuildPrerequisiteEvidence {
  status: 'succeeded' | 'failed' | 'blocked';
  testsPassed: number | null;
  testsFailed: number | null;
  evidencePath: string | null;
  evidenceSha256: string | null;
  buildPrerequisiteFingerprint?: string;
}

export function isBuildPrerequisiteCandidate(value: BuildPrerequisiteEvidence): boolean {
  return value.status === 'failed'
    && !(Number(value.testsFailed) > 0) && !(Number(value.testsPassed) > 0)
    && typeof value.buildPrerequisiteFingerprint === 'string' && /^[a-f0-9]{64}$/.test(value.buildPrerequisiteFingerprint)
    && typeof value.evidenceSha256 === 'string' && /^[a-f0-9]{64}$/.test(value.evidenceSha256)
    && Boolean(value.evidencePath);
}

export function confirmedPrerequisiteFingerprint(first: BuildPrerequisiteEvidence, repeated: BuildPrerequisiteEvidence): string | undefined {
  return isBuildPrerequisiteCandidate(first) && isBuildPrerequisiteCandidate(repeated)
    && first.buildPrerequisiteFingerprint === repeated.buildPrerequisiteFingerprint
    && first.evidenceSha256 !== repeated.evidenceSha256
    && first.evidencePath !== repeated.evidencePath
    ? first.buildPrerequisiteFingerprint : undefined;
}
