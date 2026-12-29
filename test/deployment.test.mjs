import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import Fastify from 'fastify';
import {
  buildRollbackProposal,
  deploymentIdempotencyKey,
  evaluateDeployEligibility,
  httpDeploymentProvider,
  rollbackIdempotencyKey,
  toPostMergeDeployment,
} from '../dist/deployment.js';
import { registerDeploymentApi } from '../dist/deployment-api.js';
import { inMemoryDeploymentStore } from '../dist/deployment-store.js';
import { createDeploymentActivities } from '../dist/deployment-activities.js';
import { createPostMergeActivities } from '../dist/post-merge-activities.js';
import { inMemoryPostMergeStore } from '../dist/post-merge-store.js';

const sha = 'a'.repeat(40);
const previousSha = 'b'.repeat(40);

test('evaluateDeployEligibility skips unlabelled tasks even when a deploy target is configured', () => {
  const result = evaluateDeployEligibility(
    { labels: ['backend', 'priority:high'] },
    { enabled: true, target: 'staging' },
  );
  assert.equal(result.shouldDeploy, false);
  assert.equal(result.target, null);
  assert.match(result.reason, /deploy label/i);
});

test('evaluateDeployEligibility skips labelled tasks when no deploy target is configured', () => {
  const disabled = evaluateDeployEligibility(
    { labels: ['deploy'] },
    { enabled: false, target: null },
  );
  assert.equal(disabled.shouldDeploy, false);
  assert.equal(disabled.target, null);
  assert.match(disabled.reason, /target/i);

  const missing = evaluateDeployEligibility({ labels: ['Deploy'] }, undefined);
  assert.equal(missing.shouldDeploy, false);
  assert.equal(missing.target, null);
});

test('evaluateDeployEligibility enables deployment only when task has deploy label and target is configured', () => {
  const result = evaluateDeployEligibility(
    { labels: ['  Deploy '] },
    { enabled: true, target: 'production' },
  );
  assert.equal(result.shouldDeploy, true);
  assert.equal(result.target, 'production');
});

test('idempotency keys are deterministic and scoped to run, target, and revision', () => {
  const k1 = deploymentIdempotencyKey({ jiraKey: 'ERW-42', run: 1 }, 'production', sha);
  const k2 = deploymentIdempotencyKey({ jiraKey: 'ERW-42', run: 1 }, 'production', sha.toUpperCase());
  const k3 = deploymentIdempotencyKey({ jiraKey: 'ERW-42', run: 2 }, 'production', sha);
  const k4 = deploymentIdempotencyKey({ jiraKey: 'ERW-42', run: 1 }, 'staging', sha);
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
  assert.notEqual(k1, k4);

  const rk1 = rollbackIdempotencyKey({ jiraKey: 'ERW-42', run: 1 }, 'production', previousSha);
  const rk2 = rollbackIdempotencyKey({ jiraKey: 'ERW-42', run: 1 }, 'production', previousSha);
  const rk3 = rollbackIdempotencyKey({ jiraKey: 'ERW-42', run: 1 }, 'production', null);
  assert.equal(rk1, rk2);
  assert.notEqual(rk1, rk3);
});

test('buildRollbackProposal captures failed revision, target, previous healthy revision, reason, and evidence URL', () => {
  const proposal = buildRollbackProposal({
    run: { jiraKey: 'ERW-42', run: 1 },
    target: 'production',
    failedRevision: sha,
    rollbackToRevision: previousSha,
    reason: 'Smoke check returned HTTP 503 on /health',
    proposedAt: '2026-12-21T15:30:00.000Z',
    evidenceUrl: 'http://127.0.0.1:3000/runs/ERW-42/1/deployment',
  });
  assert.equal(proposal.revision, `rollback-${sha.slice(0, 12)}`);
  assert.equal(proposal.target, 'production');
  assert.equal(proposal.failedRevision, sha);
  assert.equal(proposal.rollbackToRevision, previousSha);
  assert.equal(proposal.evidenceUrl, 'http://127.0.0.1:3000/runs/ERW-42/1/deployment');
});

test('toPostMergeDeployment projects skipped, succeeded, rolled-back, and intervention-required records', () => {
  const base = {
    jiraKey: 'ERW-42',
    run: 1,
    workflowId: 'lead/ERW-42/1',
    executionId: '00000000-0000-4000-8000-000000000001',
    deployRequired: false,
    target: null,
    mergeCommitSha: sha,
    idempotencyKey: null,
    deployment: null,
    smokeCheck: null,
    rollbackProposal: null,
    rollbackDecision: null,
    rollbackExecution: null,
    recoveryCheck: null,
    interventionRequired: false,
    interventionDetail: null,
    detail: 'No deploy label; deployment is not required',
    createdAt: '2026-12-21T15:30:00.000Z',
    updatedAt: '2026-12-21T15:30:00.000Z',
  };

  assert.deepEqual(toPostMergeDeployment({ ...base, status: 'skipped' }), {
    required: false,
    status: 'skipped',
    detail: 'No deploy label; deployment is not required',
    url: null,
  });

  assert.deepEqual(toPostMergeDeployment({
    ...base,
    deployRequired: true,
    target: 'production',
    status: 'succeeded',
    deployment: { deploymentId: 'dep-1', status: 'succeeded', target: 'production', revision: sha, previousRevision: previousSha, url: 'https://deploy.example.test/1', detail: 'Deployed', deployedAt: '2026-12-21T15:30:01.000Z' },
    detail: 'Deployment and smoke check succeeded',
  }), {
    required: true,
    status: 'succeeded',
    detail: 'Deployment and smoke check succeeded',
    url: 'https://deploy.example.test/1',
    target: 'production',
    smokeCheck: null,
  });

  const rolledBack = toPostMergeDeployment({
    ...base,
    deployRequired: true,
    target: 'production',
    status: 'rolled-back',
    detail: 'Rollback approved by U01; recovery smoke check passed',
  });
  assert.equal(rolledBack.required, true);
  assert.equal(rolledBack.status, 'failed');
  assert.equal(rolledBack.resolution, 'rolled-back');
  assert.match(rolledBack.detail, /Rollback approved/);

  const intervention = toPostMergeDeployment({
    ...base,
    deployRequired: true,
    target: 'production',
    status: 'intervention-required',
    interventionRequired: true,
    interventionDetail: 'Rollback rejected by U01: investigating live traffic',
    detail: 'Rollback rejected by U01: investigating live traffic',
  });
  assert.equal(intervention.required, true);
  assert.equal(intervention.status, 'failed');
  assert.match(intervention.detail, /Rollback rejected/);
});

test('httpDeploymentProvider sends Idempotency-Key on deploy and rollback and evaluates smoke check status', async () => {
  const seen = [];
  let healthOk = false;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      seen.push({ method: req.method, url: req.url, idempotencyKey: req.headers['idempotency-key'], body });
      if (req.url === '/deploy') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          deploymentId: 'dep-http-1',
          status: 'succeeded',
          previousRevision: previousSha,
          url: 'http://127.0.0.1/deployments/dep-http-1',
          detail: 'Deployed revision to staging',
        }));
        return;
      }
      if (req.url?.startsWith('/health')) {
        res.writeHead(healthOk ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: healthOk ? 'ok' : 'degraded' }));
        return;
      }
      if (req.url === '/rollback') {
        healthOk = true;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          rollbackId: 'rb-http-1',
          status: 'succeeded',
          restoredRevision: previousSha,
          url: 'http://127.0.0.1/rollbacks/rb-http-1',
          detail: 'Rolled back staging to previous healthy revision',
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const provider = httpDeploymentProvider({
      deployUrl: `${base}/deploy`,
      smokeUrl: `${base}/health`,
      rollbackUrl: `${base}/rollback`,
      token: 'fixture-deploy-token',
    });
    const dep = await provider.deploy({
      run: { jiraKey: 'ERW-42', run: 1 },
      target: 'staging',
      revision: sha,
      idempotencyKey: 'deploy:ERW-42:1:staging:key',
    });
    assert.equal(dep.status, 'succeeded');
    assert.equal(dep.previousRevision, previousSha);

    const failedSmoke = await provider.runSmokeCheck({
      run: { jiraKey: 'ERW-42', run: 1 },
      target: 'staging',
      revision: sha,
      phase: 'post-deploy',
    });
    assert.equal(failedSmoke.status, 'failed');
    assert.equal(failedSmoke.httpStatus, 503);

    const rb = await provider.rollback({
      run: { jiraKey: 'ERW-42', run: 1 },
      target: 'staging',
      failedRevision: sha,
      rollbackToRevision: previousSha,
      idempotencyKey: 'rollback:ERW-42:1:staging:key',
      approvedBy: 'U01SUPERVISOR',
    });
    assert.equal(rb.status, 'succeeded');

    const recoverySmoke = await provider.runSmokeCheck({
      run: { jiraKey: 'ERW-42', run: 1 },
      target: 'staging',
      revision: previousSha,
      phase: 'post-rollback',
    });
    assert.equal(recoverySmoke.status, 'passed');
    assert.equal(recoverySmoke.httpStatus, 200);

    assert.equal(seen[0].idempotencyKey, 'deploy:ERW-42:1:staging:key');
    assert.equal(seen[2].idempotencyKey, 'rollback:ERW-42:1:staging:key');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

function activityFixture({
  deployEnabled = true,
  deployTarget = 'staging',
  deployStatus = 'succeeded',
  smokeStatuses = ['passed'],
  rollbackStatus = 'succeeded',
  mergeCommitSha = sha,
} = {}) {
  const store = inMemoryDeploymentStore(() => new Date('2026-12-21T15:30:00.000Z'));
  const calls = { deploy: [], smoke: [], rollback: [] };
  const smokeQueue = [...smokeStatuses];
  const provider = {
    async deploy(input) {
      calls.deploy.push(input);
      return {
        deploymentId: `dep-${calls.deploy.length}`,
        status: deployStatus,
        target: input.target,
        revision: input.revision,
        previousRevision: previousSha,
        url: `https://deploy.example.test/${calls.deploy.length}`,
        detail: deployStatus === 'succeeded' ? 'Deployment completed' : 'Container failed to start',
        deployedAt: '2026-12-21T15:30:01.000Z',
      };
    },
    async runSmokeCheck(input) {
      calls.smoke.push(input);
      const status = smokeQueue.shift() ?? 'passed';
      return {
        status,
        phase: input.phase,
        target: input.target,
        revision: input.revision,
        url: `https://service.example.test/health?phase=${input.phase}`,
        httpStatus: status === 'passed' ? 200 : 503,
        detail: status === 'passed' ? 'Service health OK' : 'Smoke check HTTP 503',
        checkedAt: '2026-12-21T15:30:02.000Z',
      };
    },
    async rollback(input) {
      calls.rollback.push(input);
      return {
        rollbackId: `rb-${calls.rollback.length}`,
        idempotencyKey: input.idempotencyKey,
        status: rollbackStatus,
        target: input.target,
        restoredRevision: input.rollbackToRevision,
        url: `https://deploy.example.test/rollback/${calls.rollback.length}`,
        detail: rollbackStatus === 'succeeded' ? 'Restored previous healthy revision' : 'Rollback command failed',
        executedAt: '2026-12-21T15:30:05.000Z',
      };
    },
  };
  const activities = createDeploymentActivities(null, {
    evidenceBaseUrl: 'http://127.0.0.1:3000',
    readPilot: async () => ({
      version: 1,
      project: {
        jira: { projectKey: 'ERW' },
        deploy: { enabled: deployEnabled, target: deployEnabled ? deployTarget : null },
      },
    }),
  }, {
    store,
    provider,
    readMergeCommitSha: async () => mergeCommitSha,
    now: () => new Date('2026-12-21T15:30:00.000Z'),
  });
  const run = {
    jiraKey: 'ERW-42',
    run: 1,
    workflowId: 'lead/ERW-42/1',
    executionId: '00000000-0000-4000-8000-000000000042',
  };
  return { store, calls, provider, activities, run };
}

test('httpDeploymentProvider does not treat HTTP 202 or queued deploy/rollback responses as completed', async () => {
  const provider202 = httpDeploymentProvider(
    {
      deployUrl: 'https://deploy.example.test/deploy',
      smokeUrl: 'https://deploy.example.test/health',
      rollbackUrl: 'https://deploy.example.test/rollback',
    },
    async () => new Response(JSON.stringify({ status: 'queued' }), {
      status: 202,
      headers: { 'content-type': 'application/json' },
    }),
  );
  await assert.rejects(
    () => provider202.deploy({
      run: { jiraKey: 'ERW-42', run: 1 },
      target: 'staging',
      revision: sha,
      idempotencyKey: 'deploy-key',
    }),
    /still in progress/i,
  );
  await assert.rejects(
    () => provider202.rollback({
      run: { jiraKey: 'ERW-42', run: 1 },
      target: 'staging',
      failedRevision: sha,
      rollbackToRevision: previousSha,
      idempotencyKey: 'rollback-key',
      approvedBy: 'U_SUPERVISOR',
    }),
    /still in progress/i,
  );
});

test('httpDeploymentProvider fails smoke checks when response body disconnects or contains malformed JSON', async () => {
  const provider = httpDeploymentProvider(
    {
      deployUrl: 'https://deploy.example.test/deploy',
      smokeUrl: 'https://deploy.example.test/health',
      rollbackUrl: 'https://deploy.example.test/rollback',
    },
    async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      async text() {
        throw new Error('socket hang up');
      },
    }),
  );
  const disconnected = await provider.runSmokeCheck({
    run: { jiraKey: 'ERW-42', run: 1 },
    target: 'staging',
    revision: sha,
    phase: 'post-deploy',
  });
  assert.equal(disconnected.status, 'failed');
  assert.match(disconnected.detail, /incomplete|socket hang up/i);

  const malformedProvider = httpDeploymentProvider(
    {
      deployUrl: 'https://deploy.example.test/deploy',
      smokeUrl: 'https://deploy.example.test/health',
      rollbackUrl: 'https://deploy.example.test/rollback',
    },
    async () => new Response('{"status":"ok"', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
  const malformed = await malformedProvider.runSmokeCheck({
    run: { jiraKey: 'ERW-42', run: 1 },
    target: 'staging',
    revision: sha,
    phase: 'post-deploy',
  });
  assert.equal(malformed.status, 'failed');
  assert.match(malformed.detail, /malformed JSON/i);

  const plainTextProvider = httpDeploymentProvider(
    {
      deployUrl: 'https://deploy.example.test/deploy',
      smokeUrl: 'https://deploy.example.test/health',
      rollbackUrl: 'https://deploy.example.test/rollback',
    },
    async () => new Response('[OK]', {
      status: 200,
      headers: { 'content-type': 'text/plain' },
    }),
  );
  const plainText = await plainTextProvider.runSmokeCheck({
    run: { jiraKey: 'ERW-42', run: 1 },
    target: 'staging',
    revision: sha,
    phase: 'post-deploy',
  });
  assert.equal(plainText.status, 'passed');
});

test('deployConfirmedMerge queries GitHub confirmMerge to backfill a missing merge commit SHA', async () => {
  const store = inMemoryDeploymentStore(() => new Date('2026-12-21T15:30:00.000Z'));
  const deployedRevisions = [];
  let confirmCalls = 0;
  const activities = createDeploymentActivities(null, {
    evidenceBaseUrl: 'http://127.0.0.1:3000',
    readPilot: async () => ({
      version: 1,
      project: {
        jira: { projectKey: 'ERW' },
        deploy: { enabled: true, target: 'staging' },
      },
    }),
  }, {
    store,
    mergeQueueStore: {
      async read() {
        return {
          status: 'merged',
          mergeCommitSha: null,
          mergedRevision: previousSha,
          target: { repository: '35HaRRy/Project-Commander-Erwin', number: 42, branch: 'feat/42', base: 'master', url: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/42' },
        };
      },
    },
    githubProvider: {
      async confirmMerge() {
        confirmCalls += 1;
        return {
          merged: true,
          mergeCommitSha: sha,
          headSha: previousSha,
          mergedAt: '2026-12-21T15:29:00.000Z',
          additions: 1,
          deletions: 0,
          changedFiles: 1,
        };
      },
    },
    provider: {
      async deploy(input) {
        deployedRevisions.push(input.revision);
        return {
          deploymentId: 'dep-backfilled',
          status: 'succeeded',
          target: input.target,
          revision: input.revision,
          previousRevision: previousSha,
          url: null,
          detail: 'Deployed',
          deployedAt: '2026-12-21T15:30:00.000Z',
        };
      },
      async runSmokeCheck(input) {
        return {
          status: 'passed',
          phase: input.phase,
          target: input.target,
          revision: input.revision,
          url: null,
          httpStatus: 200,
          detail: 'Healthy',
          checkedAt: '2026-12-21T15:30:01.000Z',
        };
      },
      async rollback() {
        throw new Error('should not rollback');
      },
    },
    now: () => new Date('2026-12-21T15:30:00.000Z'),
  });
  const run = { jiraKey: 'ERW-42', run: 1, workflowId: 'lead/ERW-42/1', executionId: '00000000-0000-4000-8000-000000000001' };
  const result = await activities.deployConfirmedMerge(run, 9, { labels: ['deploy'] });
  assert.equal(result.status, 'succeeded');
  assert.equal(confirmCalls, 1);
  assert.deepEqual(deployedRevisions, [sha]);
});

test('deployConfirmedMerge refuses to deploy when confirmed merge commit SHA is not yet available', async () => {
  const { calls, activities, run } = activityFixture({ mergeCommitSha: null });
  await assert.rejects(
    () => activities.deployConfirmedMerge(run, 9, { labels: ['deploy'] }),
    /confirmed merge commit SHA is not yet available/i,
  );
  assert.equal(calls.deploy.length, 0);
});

test('deployConfirmedMerge skips unlabelled tasks without calling GitHub confirmMerge', async () => {
  const store = inMemoryDeploymentStore(() => new Date('2026-12-21T15:30:00.000Z'));
  const activities = createDeploymentActivities(null, {
    evidenceBaseUrl: 'http://127.0.0.1:3000',
    readPilot: async () => ({
      version: 1,
      project: { jira: { projectKey: 'ERW' }, deploy: { enabled: true, target: 'staging' } },
    }),
  }, {
    store,
    mergeQueueStore: {
      async read() {
        return {
          status: 'merged',
          mergeCommitSha: null,
          mergedRevision: previousSha,
          target: { repository: '35HaRRy/Project-Commander-Erwin', number: 42, branch: 'feat/42', base: 'master', url: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/42' },
        };
      },
    },
    githubProvider: {
      async confirmMerge() {
        throw new Error('GitHub unavailable');
      },
    },
    now: () => new Date('2026-12-21T15:30:00.000Z'),
  });
  const run = { jiraKey: 'ERW-42', run: 1, workflowId: 'lead/ERW-42/1', executionId: '00000000-0000-4000-8000-000000000001' };
  const result = await activities.deployConfirmedMerge(run, 9, { labels: ['feature'] });
  assert.equal(result.status, 'skipped');
  assert.equal(result.record.interventionRequired, false);
});

test('deployConfirmedMerge skips unlabelled tasks and records skipped outcome durably', async () => {
  const { store, calls, activities, run } = activityFixture();
  const result = await activities.deployConfirmedMerge(run, 9, { labels: ['feature'] });
  assert.equal(result.status, 'skipped');
  assert.equal(result.duplicate, false);
  assert.equal(calls.deploy.length, 0);
  assert.equal(calls.smoke.length, 0);
  const stored = await store.read(run);
  assert.equal(stored?.status, 'skipped');
  assert.equal(stored?.deployRequired, false);
});

test('deployConfirmedMerge skips labelled tasks when no target is configured', async () => {
  const { store, calls, activities, run } = activityFixture({ deployEnabled: false });
  const result = await activities.deployConfirmedMerge(run, 9, { labels: ['deploy'] });
  assert.equal(result.status, 'skipped');
  assert.equal(calls.deploy.length, 0);
  const stored = await store.read(run);
  assert.equal(stored?.status, 'skipped');
  assert.equal(stored?.deployRequired, false);
});

test('deployConfirmedMerge deploys idempotently and verifies smoke success', async () => {
  const { store, calls, activities, run } = activityFixture({ smokeStatuses: ['passed'] });
  const first = await activities.deployConfirmedMerge(run, 9, { labels: ['deploy'] });
  assert.equal(first.status, 'succeeded');
  assert.equal(first.duplicate, false);
  assert.equal(calls.deploy.length, 1);
  assert.equal(calls.smoke.length, 1);

  const duplicate = await activities.deployConfirmedMerge(run, 9, { labels: ['deploy'] });
  assert.equal(duplicate.status, 'succeeded');
  assert.equal(duplicate.duplicate, true);
  assert.equal(calls.deploy.length, 1);
  assert.equal(calls.smoke.length, 1);

  const stored = await store.read(run);
  assert.equal(stored?.status, 'succeeded');
  assert.equal(stored?.smokeCheck?.status, 'passed');
});

test('deployConfirmedMerge proposes rollback after smoke failure without auto-rolling back', async () => {
  const { store, calls, activities, run } = activityFixture({ smokeStatuses: ['failed'] });
  const result = await activities.deployConfirmedMerge(run, 9, { labels: ['deploy'] });
  assert.equal(result.status, 'rollback-proposed');
  assert.equal(calls.deploy.length, 1);
  assert.equal(calls.smoke.length, 1);
  assert.equal(calls.rollback.length, 0);
  assert.equal(result.record.rollbackProposal?.failedRevision, sha);
  assert.equal(result.record.rollbackProposal?.rollbackToRevision, previousSha);

  // Retry is idempotent and returns existing rollback proposal without re-deploying
  const retry = await activities.deployConfirmedMerge(run, 9, { labels: ['deploy'] });
  assert.equal(retry.status, 'rollback-proposed');
  assert.equal(retry.duplicate, true);
  assert.equal(calls.deploy.length, 1);
  assert.equal((await store.read(run))?.status, 'rollback-proposed');
});

test('executeApprovedRollback runs idempotent rollback and verifies recovery after explicit human approval', async () => {
  const { store, calls, activities, run } = activityFixture({ smokeStatuses: ['failed', 'passed'] });
  const proposed = await activities.deployConfirmedMerge(run, 9, { labels: ['deploy'] });
  assert.equal(proposed.status, 'rollback-proposed');

  const decision = {
    gate: 'rollback-approval',
    revision: proposed.record.rollbackProposal.revision,
    decisionRound: 1,
    actor: 'U01SUPERVISOR',
    action: 'approve',
    decidedAt: '2026-12-21T15:30:04.000Z',
  };
  const recovered = await activities.executeApprovedRollback(run, 9, decision);
  assert.equal(recovered.status, 'rolled-back');
  assert.equal(recovered.duplicate, false);
  assert.equal(calls.rollback.length, 1);
  assert.equal(calls.rollback[0].approvedBy, 'U01SUPERVISOR');
  assert.equal(calls.smoke.length, 2);
  assert.equal(calls.smoke[1].phase, 'post-rollback');
  assert.equal(recovered.record.recoveryCheck?.status, 'passed');
  assert.equal(recovered.record.interventionRequired, false);

  // Retry is idempotent
  const retry = await activities.executeApprovedRollback(run, 9, decision);
  assert.equal(retry.status, 'rolled-back');
  assert.equal(retry.duplicate, true);
  assert.equal(calls.rollback.length, 1);
  assert.equal((await store.read(run))?.status, 'rolled-back');
});

test('executeApprovedRollback surfaces intervention when recovery smoke check fails', async () => {
  const { store, activities, run } = activityFixture({ smokeStatuses: ['failed', 'failed'] });
  const proposed = await activities.deployConfirmedMerge(run, 9, { labels: ['deploy'] });
  const failedRecovery = await activities.executeApprovedRollback(run, 9, {
    gate: 'rollback-approval',
    revision: proposed.record.rollbackProposal.revision,
    decisionRound: 1,
    actor: 'U01SUPERVISOR',
    action: 'approve',
    decidedAt: '2026-12-21T15:30:04.000Z',
  });
  assert.equal(failedRecovery.status, 'rollback-failed');
  assert.equal(failedRecovery.record.interventionRequired, true);
  assert.match(failedRecovery.record.interventionDetail ?? '', /recovery/i);
  const interventions = await store.listInterventions();
  assert.equal(interventions.length, 1);
  assert.equal(interventions[0].jiraKey, 'ERW-42');
});

test('recordRollbackRejection surfaces human rejection for operator intervention', async () => {
  const { store, calls, activities, run } = activityFixture({ smokeStatuses: ['failed'] });
  const proposed = await activities.deployConfirmedMerge(run, 9, { labels: ['deploy'] });
  const rejected = await activities.recordRollbackRejection(run, 9, {
    gate: 'rollback-approval',
    revision: proposed.record.rollbackProposal.revision,
    decisionRound: 1,
    actor: 'U01SUPERVISOR',
    action: 'reject',
    reason: 'Keep current revision while inspecting database state',
    decidedAt: '2026-12-21T15:30:04.000Z',
  });
  assert.equal(rejected.status, 'intervention-required');
  assert.equal(calls.rollback.length, 0);
  assert.equal(rejected.record.interventionRequired, true);
  assert.equal(rejected.record.rollbackDecision?.action, 'reject');
  assert.match(rejected.record.interventionDetail ?? '', /U01SUPERVISOR/);
  assert.match(rejected.record.interventionDetail ?? '', /database state/);
  const interventions = await store.listInterventions();
  assert.equal(interventions.length, 1);
});

test('completePostMerge uses the recorded deployment outcome before closure without re-polling GitHub', async () => {
  const { store, activities: deployActivities, run } = activityFixture({ smokeStatuses: ['failed', 'passed'] });
  const proposed = await deployActivities.deployConfirmedMerge(run, 9, { labels: ['deploy'] });
  await deployActivities.executeApprovedRollback(run, 9, {
    gate: 'rollback-approval',
    revision: proposed.record.rollbackProposal.revision,
    decisionRound: 1,
    actor: 'U01SUPERVISOR',
    action: 'approve',
    decidedAt: '2026-12-21T15:30:04.000Z',
  });

  let githubDeployPolls = 0;
  const postMerge = createPostMergeActivities(null, {
    github: { repository: 'example/project', baseBranch: 'master', token: 'fixture' },
    evidenceBaseUrl: 'http://127.0.0.1:3000',
  }, {
    postMergeStore: inMemoryPostMergeStore(),
    deploymentStore: store,
    mergeQueueStore: {
      async read() {
        return {
          status: 'merged',
          target: { number: 42 },
          mergedRevision: sha,
          mergeCommitSha: sha,
        };
      },
    },
    provider: {
      async confirmMerge() {
        return {
          merged: true,
          mergedAt: '2026-12-21T15:29:59.000Z',
          mergeCommitSha: sha,
          headSha: sha,
          url: 'https://github.com/example/project/pull/42',
          title: 'Deploy feature',
          branch: 'devin/erw-42',
        };
      },
      async listChangedFiles() {
        return ['src/deployment.ts'];
      },
      async deploymentForSha() {
        githubDeployPolls += 1;
        return { state: 'success', detail: 'Should not be polled', url: null };
      },
    },
    readTimeline: async () => [{ step: 'intake', outcome: 'started', occurredAt: '2026-12-21T15:00:00.000Z' }],
    readBudgetReservations: async () => [],
    readReadyAt: async () => '2026-12-21T15:00:00.000Z',
    readHumanWaits: async () => [],
    now: () => new Date('2026-12-21T15:31:00.000Z'),
  });

  const summary = await postMerge.completePostMerge(run, 10, { labels: ['deploy'] });
  assert.equal(summary.status, 'summarized');
  assert.equal(githubDeployPolls, 0);
  assert.equal(summary.record.deployment.required, true);
  assert.equal(summary.record.deployment.status, 'failed');
  assert.equal(summary.record.metrics.outcome, 'failed');
});

test('recordDeploymentIntervention marks stuck or cancelled runs for intervention even when no prior record exists', async () => {
  const { store, activities, run } = activityFixture();
  const recorded = await activities.recordDeploymentIntervention(run, 9, 'Provider outage exhausted retries');
  assert.equal(recorded.status, 'intervention-required');
  const stored = await store.read(run);
  assert.equal(stored?.status, 'intervention-required');
  assert.equal(stored?.interventionRequired, true);
  assert.match(stored?.interventionDetail ?? '', /Provider outage exhausted retries/);
});

test('registerDeploymentApi serves durable deployment records and intervention listings', async () => {
  const { store, activities, run } = activityFixture({ smokeStatuses: ['failed'] });
  const app = Fastify();
  await app.register(registerDeploymentApi, { store });

  const missing = await app.inject({ method: 'GET', url: '/runs/ERW-999/1/deployment' });
  assert.equal(missing.statusCode, 404);

  const proposed = await activities.deployConfirmedMerge(run, 9, { labels: ['deploy'] });
  assert.equal(proposed.status, 'rollback-proposed');
  await activities.recordRollbackRejection(run, 9, {
    gate: 'rollback-approval',
    revision: proposed.record.rollbackProposal.revision,
    decisionRound: 1,
    action: 'reject',
    actor: 'U_SUPERVISOR',
    reason: 'Keep staging live to inspect failure',
    decidedAt: '2026-12-21T15:06:00Z',
  });

  const fetched = await app.inject({ method: 'GET', url: `/runs/${run.jiraKey}/${run.run}/deployment` });
  assert.equal(fetched.statusCode, 200);
  assert.equal(fetched.json().status, 'intervention-required');

  const secondRun = { ...run, jiraKey: 'ERW-43', workflowId: 'lead/ERW-43/1' };
  await activities.recordDeploymentIntervention(secondRun, 9, 'Second intervention');

  const page1 = await app.inject({ method: 'GET', url: '/deployments/interventions?limit=1&offset=0' });
  assert.equal(page1.statusCode, 200);
  assert.equal(page1.json().interventions.length, 1);
  assert.equal(page1.json().limit, 1);
  assert.equal(page1.json().offset, 0);

  const page2 = await app.inject({ method: 'GET', url: '/deployments/interventions?limit=1&offset=1' });
  assert.equal(page2.statusCode, 200);
  assert.equal(page2.json().interventions.length, 1);
  assert.notEqual(page2.json().interventions[0].jiraKey, page1.json().interventions[0].jiraKey);
  await app.close();
});
