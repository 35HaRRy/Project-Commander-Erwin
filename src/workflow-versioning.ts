import type { VersioningBehavior } from '@temporalio/common';
import type { WorkerDeploymentOptions } from '@temporalio/worker';

export const WORKFLOW_VERSION_V1 = 'lead-v1';
export const WORKFLOW_VERSION_V2 = 'lead-v2';
export const WORKFLOW_UPGRADE_PATCH_ID = 'lead-workflow-v2-upgrade';
export const workflowVersionQueryName = 'workflowVersion';

export interface WorkflowVersionInfo {
  version: string;
  patchId: string;
  patched: boolean;
}

export function resolveWorkflowVersionInfo(isPatched: boolean): WorkflowVersionInfo {
  return {
    version: isPatched ? WORKFLOW_VERSION_V2 : WORKFLOW_VERSION_V1,
    patchId: WORKFLOW_UPGRADE_PATCH_ID,
    patched: isPatched,
  };
}

export function workerDeploymentOptionsFromEnv(env: NodeJS.ProcessEnv): WorkerDeploymentOptions | undefined {
  const buildId = env.WORKER_BUILD_ID?.trim();
  if (!buildId) return undefined;
  const deploymentName = env.WORKER_DEPLOYMENT_NAME?.trim() || 'pc-erwin-lead';
  const rawBehavior = env.WORKER_VERSIONING_BEHAVIOR?.trim().toUpperCase() || 'PINNED';
  if (rawBehavior !== 'PINNED' && rawBehavior !== 'AUTO_UPGRADE') {
    throw new Error(`Invalid WORKER_VERSIONING_BEHAVIOR '${rawBehavior}'; expected PINNED or AUTO_UPGRADE.`);
  }
  const defaultVersioningBehavior: VersioningBehavior = rawBehavior;
  return {
    version: { deploymentName, buildId },
    useWorkerVersioning: true,
    defaultVersioningBehavior,
  };
}
