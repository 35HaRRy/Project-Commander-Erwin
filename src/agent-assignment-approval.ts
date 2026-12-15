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

export function assignmentChangeApprovalMarker(change: {
  scopeType: AssignmentScopeType;
  projectKey: string | null;
  projectPolicy?: ProjectPolicy | null;
  assignments: RoleAssignmentOverrides;
}): string {
  const canonical = JSON.stringify(canonicalize({
    scopeType: change.scopeType,
    projectKey: change.projectKey,
    projectPolicy: change.projectPolicy ?? null,
    assignments: change.assignments,
  }));
  const digest = createHash('sha256').update(canonical).digest('hex');
  return `agent-assignment-sha256:${digest}`;
}
