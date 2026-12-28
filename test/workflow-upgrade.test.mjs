import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

test('workflow versioning resolves v1/v2 info and parses worker deployment env options', async () => {
  const mod = await import('../dist/workflow-versioning.js');

  assert.deepEqual(mod.resolveWorkflowVersionInfo(false), {
    version: 'lead-v1',
    patchId: 'lead-workflow-v2-upgrade',
    patched: false,
  });
  assert.deepEqual(mod.resolveWorkflowVersionInfo(true), {
    version: 'lead-v2',
    patchId: 'lead-workflow-v2-upgrade',
    patched: true,
  });

  assert.equal(mod.workerDeploymentOptionsFromEnv({}), undefined);
  assert.deepEqual(
    mod.workerDeploymentOptionsFromEnv({
      WORKER_BUILD_ID: '2026.12.28-v2',
    }),
    {
      version: { deploymentName: 'pc-erwin-lead', buildId: '2026.12.28-v2' },
      useWorkerVersioning: true,
      defaultVersioningBehavior: 'PINNED',
    },
  );
  assert.deepEqual(
    mod.workerDeploymentOptionsFromEnv({
      WORKER_DEPLOYMENT_NAME: 'erwin-prod',
      WORKER_BUILD_ID: '2026.12.28-v3',
      WORKER_VERSIONING_BEHAVIOR: 'AUTO_UPGRADE',
    }),
    {
      version: { deploymentName: 'erwin-prod', buildId: '2026.12.28-v3' },
      useWorkerVersioning: true,
      defaultVersioningBehavior: 'AUTO_UPGRADE',
    },
  );
  assert.throws(
    () => mod.workerDeploymentOptionsFromEnv({
      WORKER_BUILD_ID: 'v4',
      WORKER_VERSIONING_BEHAVIOR: 'INVALID',
    }),
    /Invalid WORKER_VERSIONING_BEHAVIOR/,
  );
});

test('workflows.ts wires workflowVersionQuery and WORKFLOW_UPGRADE_PATCH_ID for lead and jiraLead', async () => {
  const workflowsSource = await readFile(resolve('src/workflows.ts'), 'utf8');
  assert.match(workflowsSource, /WORKFLOW_UPGRADE_PATCH_ID/);
  assert.match(workflowsSource, /workflowVersionQueryName/);
  assert.match(workflowsSource, /recordRunWorkflowVersion/);
  const workerSource = await readFile(resolve('src/worker.ts'), 'utf8');
  assert.match(workerSource, /workerDeploymentOptionsFromEnv/);
});
