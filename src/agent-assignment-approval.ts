import { createHash } from 'node:crypto';
import type { ProjectPolicy, RoleAssignmentOverrides } from './agent-assignments.js';
import type { AssignmentScopeType } from './agent-assignment-store.js';

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = canonicalize((value as Record<string, unknown>)[key]);
      if (item !== undefined) result[key] = item;
    }
    return result;
  }
  return value;
}

interface AssignmentApprovalChange {
  versionId: string;
  scopeType: AssignmentScopeType;
  projectKey: string | null;
  projectPolicy?: ProjectPolicy | null;
  assignments: RoleAssignmentOverrides;
}

function approvalPayload(change: AssignmentApprovalChange) {
  return canonicalize({
    schema: 'pc-erwin/agent-assignment-approval/v1',
    versionId: change.versionId,
    scopeType: change.scopeType,
    projectKey: change.projectKey,
    projectPolicy: change.projectPolicy ?? null,
    assignments: change.assignments,
  });
}

export function assignmentChangeApprovalMarker(change: AssignmentApprovalChange): string {
  const canonical = JSON.stringify(approvalPayload(change));
  const digest = createHash('sha256').update(canonical).digest('hex');
  return `agent-assignment-sha256:${digest}`;
}

export function assignmentChangeApprovalArtifact(change: AssignmentApprovalChange): {
  path: string;
  content: string;
  approvalMarker: string;
} {
  const approvalMarker = assignmentChangeApprovalMarker(change);
  const artifact = canonicalize({
    ...(approvalPayload(change) as Record<string, unknown>),
    approvalMarker,
  });
  return {
    path: `.pc-erwin/agent-assignments/${change.versionId}.json`,
    content: `${JSON.stringify(artifact, null, 2)}\n`,
    approvalMarker,
  };
}
