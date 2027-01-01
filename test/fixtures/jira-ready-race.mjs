import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, Connection, ScheduleOverlapPolicy } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { Pool } from 'pg';
import { taskQueue } from './dist/contracts.js';
import { createActivities } from './dist/activities.js';
import { createJiraActivities } from './dist/jira-activities.js';
import { defaultStage1Bundle } from './dist/triage-rules.js';
import { findJiraExecution, jiraRunStore } from './dist/jira-runs.js';
import { createJiraReconciliationActivities } from './dist/jira-reconciliation-activities.js';
import { pgJiraReconciliationStore } from './dist/jira-reconciliation-store.js';
import { pgTaskSchedulerStore } from './dist/task-scheduler-store.js';
import { maintenanceTaskQueue } from './dist/maintenance.js';
import { createBackgroundWorkActivities } from './dist/background-work-activities.js';
import { TASK_SCHEDULER_SCHEDULE_ID } from './dist/background-schedules.js';

const firstRead = Promise.withResolvers();
const finishFirstRead = Promise.withResolvers();
const heldRead = Promise.withResolvers();
const heldReadStarted = Promise.withResolvers();
let heldIssueKey = '';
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
const maintenancePool = new Pool({ connectionString: 'postgresql://maintenance_writer:local-maintenance-writer@postgres:5432/erwin' });
const reconcileStore = pgJiraReconciliationStore(maintenancePool);
const reconcileActivities = createJiraReconciliationActivities({
  config: { runField, stepField: 'customfield_10002', temporalUi: 'http://localhost:8233', authorization: 'Basic synthetic' },
  store: {
    ...reconcileStore,
    listManagedProjects: async () => [{ projectKey, baseUrl, cloudId: null, ready: true, legacy: true }],
  },
  temporal,
  schedulerStore: pgTaskSchedulerStore(maintenancePool),
  // Reconciliation observes Ready, while the first Lead admission below models a
  // stale in-flight read of Open. No real Jira requests leave the fixture.
  async send(url) {
    assert.equal(url.origin, baseUrl);
    const key = url.pathname.endsWith('/search/jql')
      ? / AND key = "([^"]+)"/.exec(url.searchParams.get('jql') ?? '')?.[1]
      : decodeURIComponent(/issue\/([^/?]+)/.exec(url.pathname)?.[1] ?? '');
    assert.ok(key, url.toString());
    const issue = { key, fields: { project: { key: projectKey }, status: { name: 'Ready' }, labels: [], [runField]: 1 } };
    return Response.json(url.pathname.endsWith('/search/jql') ? { issues: [issue], isLast: true } : issue);
  },
});
const maintenanceWorker = await Worker.create({
  connection: nativeConnection, taskQueue: maintenanceTaskQueue,
  workflowsPath: '/app/dist/maintenance-workflows.js',
  activities: {
    ...createBackgroundWorkActivities({ pool: maintenancePool, temporal, env: process.env }),
    reconcileJiraWithTemporal: reconcileActivities.reconcileJiraWithTemporal,
  },
});
let reads = 0;
let projections = 0;
const jiraActivities = createJiraActivities({
  runField, stepField: 'customfield_10002', temporalUi: 'http://localhost:8233', authorization: 'Basic synthetic',
}, jiraRunStore(pool),
async () => ({ version: 1, readiness: { canAcceptWork: true }, project: { jira: { baseUrl, projectKey } } }),
async (url) => {
  const first = ++reads === 1;
  if (first) {
    firstRead.resolve();
    await finishFirstRead.promise;
  }
  const issueKey = decodeURIComponent(/issue\/([^/?]+)/.exec(url.pathname)?.[1] ?? run.jiraKey);
  if (issueKey === heldIssueKey) {
    heldReadStarted.resolve();
    await heldRead.promise;
  }
  const ready = (issueKey === run.jiraKey && !first) || issueKey === heldIssueKey;
  return Response.json({ key: issueKey, fields: {
    project: { key: projectKey }, status: { name: ready ? 'Ready' : 'Open' }, labels: [], [runField]: 1,
  } });
});
const worker = await Worker.create({
  connection: nativeConnection, taskQueue, workflowsPath: '/app/dist/workflows.js',
  activities: {
    ...createActivities(pool, () => defaultStage1Bundle()),
    ...jiraActivities,
    async projectJiraIntake() { projections++; },
  },
});
const api = spawn(process.execPath, ['/app/dist/api.js'], {
  env: {
    ...process.env,
    DATABASE_URL: 'postgresql://control_writer:local-control-writer@postgres:5432/erwin',
    JIRA_WEBHOOK_SECRET: secret,
    JIRA_RUN_FIELD: runField,
    ERWIN_SERVICE_TOKENS: JSON.stringify([{
      id: 'race-test',
      name: 'race-test',
      token: 'race-test-token',
      role: 'owner',
      scopes: ['api:read', 'api:write', 'control:kill-switch'],
      projectKeys: null,
    }]),
  },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const url = 'http://127.0.0.1:3000';

let deliveryTimestamp = 0;
async function deliver(status, target = run) {
  // Each invocation represents a distinct Jira update, not a transport retry of
  // the same signed bytes. Include a monotonically distinct provider event time.
  deliveryTimestamp = Math.max(Date.now(), deliveryTimestamp + 1);
  const body = JSON.stringify({
    webhookEvent: 'jira:issue_updated', timestamp: deliveryTimestamp, issue: { key: target.jiraKey, fields: { [runField]: target.run, status: { name: status }, labels: [] } },
  });
  const signature = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  const response = await fetch(url + '/webhooks/jira', {
    method: 'POST', body, headers: { 'content-type': 'application/json', 'x-hub-signature': signature },
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.status, status === 'Ready' ? 202 : 204);
  assert.equal(response.headers.get('x-erwin-webhook-replay'), null, 'a new provider update must not be classified as a transport replay');
  if (status === 'Ready') {
    const result = await temporal.workflow.getHandle(`jira-intake/${target.jiraKey}`).result();
    assert.equal(result.status, 'succeeded');
    await temporal.schedule.getHandle(TASK_SCHEDULER_SCHEDULE_ID).trigger(ScheduleOverlapPolicy.BUFFER_ONE);
  }
}

try {
  await maintenanceWorker.runUntil(() => worker.runUntil(async () => {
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
    assert.equal(reads, 0, 'Open must not dispatch new work');
    await deliver('Ready');
    await Promise.race([firstRead.promise, delay(15_000, null, { ref: false }).then(() => assert.fail('No admission check'))]);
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

    const blocked = { jiraKey: `PILOT-${randomInt(1, 1_000_000_000)}`, run: 1 };
    await pool.query(
      `INSERT INTO run_cancellations (jira_key, run, workflow_id, execution_id, actor, scope)
       VALUES ($1, 1, $2, $3, 'operator@example.com', 'kill-switch')`,
      [blocked.jiraKey, `jira-lead/${blocked.jiraKey}/1`, randomUUID()],
    );
    await deliver('Ready', blocked);
    const blockedClaims = await pool.query('SELECT count(*) FROM jira_runs WHERE jira_key = $1 AND run = 1', [blocked.jiraKey]);
    assert.equal(blockedClaims.rows[0].count, '0');

    const waiting = { jiraKey: `PILOT-${randomInt(1, 1_000_000_000)}`, run: 1 };
    heldIssueKey = waiting.jiraKey;
    const delivery = deliver('Ready', waiting);
    await Promise.race([
      heldReadStarted.promise,
      delay(15_000, null, { ref: false }).then(() => assert.fail('Waiting intake admission did not start')),
    ]);
    const cancel = await fetch(`${url}/runs/${waiting.jiraKey}/1/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer race-test-token' },
      body: JSON.stringify({ actor: 'operator@example.com' }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(cancel.status, 202, await cancel.text());
    heldRead.resolve();
    await delivery;
    let cancellation;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await fetch(`${url}/runs/${waiting.jiraKey}/1/cancellation`, {
        headers: { authorization: 'Bearer race-test-token' },
        signal: AbortSignal.timeout(1_000),
      });
      if (response.ok) {
        cancellation = await response.json();
        if (cancellation.cleanupCompletedAt) break;
      }
      await delay(100);
    }
    assert.ok(cancellation?.cleanupCompletedAt, 'Jira intake cancellation cleanup did not complete');
    assert.equal(cancellation.actor, 'service:race-test');
    console.log('Ready delivery triggered a second admission check and one projection; intake cancellation and kill-switch blocking held');
  }));
} finally {
  api.kill();
  await Promise.all([pool.end(), maintenancePool.end(), connection.close(), nativeConnection.close()]);
}
