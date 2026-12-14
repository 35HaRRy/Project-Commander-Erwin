import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { Pool } from 'pg';
import { taskQueue } from './dist/contracts.js';
import { createJiraActivities } from './dist/jira-activities.js';
import { findJiraExecution, jiraRunStore } from './dist/jira-runs.js';

const firstRead = Promise.withResolvers();
const finishFirstRead = Promise.withResolvers();
const baseUrl = 'https://pilot.atlassian.net';
const projectKey = 'PILOT';
const run = { jiraKey: `PILOT-${randomInt(1, 1_000_000_000)}`, run: 1 };
const secret = 'synthetic-webhook-secret';
const runField = 'customfield_10001';
const address = process.env.TEMPORAL_ADDRESS;
const nativeConnection = await NativeConnection.connect({ address });
const connection = await Connection.connect({ address });
const temporal = new Client({ connection });
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let reads = 0;
let projections = 0;
const activities = createJiraActivities({
  runField, stepField: 'customfield_10002', temporalUi: 'http://localhost:8233', authorization: 'Basic synthetic',
}, jiraRunStore(pool),
async () => ({ version: 1, readiness: { canAcceptWork: true }, project: { jira: { baseUrl, projectKey } } }),
async () => {
  const first = ++reads === 1;
  if (first) {
    firstRead.resolve();
    await finishFirstRead.promise;
  }
  return Response.json({ key: run.jiraKey, fields: {
    project: { key: projectKey }, status: { name: first ? 'Open' : 'Ready' }, labels: [], [runField]: run.run,
  } });
});
const worker = await Worker.create({
  connection: nativeConnection, taskQueue, workflowsPath: '/app/dist/workflows.js',
  activities: { ...activities, async projectJiraIntake() { projections++; } },
});
const api = spawn(process.execPath, ['/app/dist/api.js'], {
  env: { ...process.env, JIRA_WEBHOOK_SECRET: secret, JIRA_RUN_FIELD: runField },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const url = 'http://127.0.0.1:3000';

async function deliver(status) {
  const body = JSON.stringify({
    webhookEvent: 'jira:issue_updated', issue: { key: run.jiraKey, fields: { [runField]: run.run, status: { name: status } } },
  });
  const signature = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  const response = await fetch(url + '/webhooks/jira', {
    method: 'POST', body, headers: { 'content-type': 'application/json', 'x-hub-signature': signature },
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.status, 202);
}

try {
  await worker.runUntil(async () => {
    const deadline = Date.now() + 5_000;
    for (;;) {
      try {
        const health = await fetch(url + '/health', { signal: AbortSignal.timeout(1_000) });
        if (health.ok) break;
      } catch (error) {
        if (Date.now() >= deadline) throw error;
      }
      assert.ok(Date.now() < deadline, 'API did not become ready');
      await delay(50);
    }
    await deliver('Open');
    await Promise.race([firstRead.promise, delay(5_000, null, { ref: false }).then(() => assert.fail('No admission check'))]);
    try {
      await deliver('Ready');
    } finally {
      finishFirstRead.resolve();
    }
    const handle = temporal.workflow.getHandle(`jira-lead/${run.jiraKey}/${run.run}`);
    await handle.result();
    assert.equal(reads, 2);
    assert.equal(projections, 1);
    assert.ok(await findJiraExecution(pool, run));
    console.log('Ready delivery triggered a second admission check and one projection');
  });
} finally {
  api.kill();
  await Promise.all([pool.end(), connection.close(), nativeConnection.close()]);
}
