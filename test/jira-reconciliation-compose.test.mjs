import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { Client, Connection, ScheduleClient, ScheduleOverlapPolicy } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { Pool } from 'pg';

const api = process.env.API_URL ?? 'http://127.0.0.1:3000';
const temporalAddress = process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233';
const databaseUrl = process.env.DATABASE_URL ?? 'postgres://erwin:erwin@127.0.0.1:5432/erwin';
const RUN_FIELD = 'customfield_10001';
const STEP_FIELD = 'customfield_10002';

async function waitFor(predicate, timeoutMs = 30_000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (lastError) throw lastError;
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

function startMockJiraServer(initialState) {
  const state = {
    issuesByProject: initialState.issuesByProject,
    commentsByIssue: initialState.commentsByIssue ?? new Map(),
    outageQueue: [...(initialState.outageQueue ?? [])],
    transitions: [],
    commentPosts: 0,
    commentPuts: 0,
  };

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? JSON.parse(bodyText) : {};
    const url = new URL(req.url, 'http://127.0.0.1');

    if (state.outageQueue.length > 0 && url.pathname.includes('/search')) {
      const next = state.outageQueue.shift();
      res.writeHead(next.status, {
        'content-type': 'application/json',
        ...(next.retryAfter ? { 'retry-after': String(next.retryAfter) } : {}),
      });
      res.end(JSON.stringify({ errorMessages: ['simulated outage'] }));
      return;
    }

    if (url.pathname.endsWith('/rest/api/3/search/jql') && req.method === 'POST') {
      const match = String(body.jql ?? '').match(/project\s*=\s*"([^"]+)"/);
      const projectKey = match ? match[1] : '';
      const issues = state.issuesByProject.get(projectKey) ?? [];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ issues, isLast: true }));
      return;
    }

    const transitionsMatch = url.pathname.match(/\/rest\/api\/3\/issue\/([^/]+)\/transitions$/);
    if (transitionsMatch) {
      const key = decodeURIComponent(transitionsMatch[1]);
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          transitions: [
            { id: '11', to: { name: 'Ready' } },
            { id: '21', to: { name: 'In Progress' } },
            { id: '31', to: { name: 'Blocked' } },
            { id: '41', to: { name: 'Awaiting Human' } },
            { id: '51', to: { name: 'Done' } },
            { id: '61', to: { name: 'Cancelled' } },
            { id: '71', to: { name: 'Failed' } },
          ],
        }));
        return;
      }
      if (req.method === 'POST') {
        const names = {
          '11': 'Ready', '21': 'In Progress', '31': 'Blocked', '41': 'Awaiting Human',
          '51': 'Done', '61': 'Cancelled', '71': 'Failed',
        };
        const toName = names[body.transition?.id] ?? 'In Progress';
        for (const list of state.issuesByProject.values()) {
          const issue = list.find((i) => i.key === key);
          if (issue) issue.fields.status.name = toName;
        }
        state.transitions.push({ key, to: toName });
        res.writeHead(204);
        res.end();
        return;
      }
    }

    const commentPutMatch = url.pathname.match(/\/rest\/api\/3\/issue\/([^/]+)\/comment\/([^/]+)$/);
    if (commentPutMatch && req.method === 'PUT') {
      const key = decodeURIComponent(commentPutMatch[1]);
      const id = decodeURIComponent(commentPutMatch[2]);
      const list = state.commentsByIssue.get(key) ?? [];
      const existing = list.find((c) => c.id === id);
      if (existing) existing.body = body.body;
      state.commentPuts++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id }));
      return;
    }

    const commentMatch = url.pathname.match(/\/rest\/api\/3\/issue\/([^/]+)\/comment$/);
    if (commentMatch) {
      const key = decodeURIComponent(commentMatch[1]);
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ comments: state.commentsByIssue.get(key) ?? [] }));
        return;
      }
      if (req.method === 'POST') {
        state.commentPosts++;
        const id = `c-${state.commentPosts}`;
        const list = state.commentsByIssue.get(key) ?? [];
        list.push({ id, body: body.body, properties: body.properties ?? [] });
        state.commentsByIssue.set(key, list);
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id }));
        return;
      }
    }

    const issueMatch = url.pathname.match(/\/rest\/api\/3\/issue\/([^/]+)$/);
    if (issueMatch && req.method === 'PUT') {
      const key = decodeURIComponent(issueMatch[1]);
      for (const list of state.issuesByProject.values()) {
        const issue = list.find((i) => i.key === key);
        if (issue && body.fields) Object.assign(issue.fields, body.fields);
      }
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolvePromise({ server, baseUrl: `http://127.0.0.1:${port}`, state });
    });
  });
}

test('compose: 15-minute Jira reconciliation Temporal schedule is registered with SKIP overlap', async () => {
  const { JIRA_RECONCILIATION_CRON, JIRA_RECONCILIATION_SCHEDULE_ID } = await import('../dist/jira-reconciliation.js');
  const connection = await Connection.connect({ address: temporalAddress });
  try {
    const schedules = new ScheduleClient({ connection });
    const handle = schedules.getHandle(JIRA_RECONCILIATION_SCHEDULE_ID);
    const description = await waitFor(async () => {
      try {
        return await handle.describe();
      } catch {
        return null;
      }
    }, 15_000, 300);

    assert.equal(description.scheduleId, JIRA_RECONCILIATION_SCHEDULE_ID);
    assert.equal(description.policies.overlap, ScheduleOverlapPolicy.SKIP);
    assert.equal(description.memo?.cron, JIRA_RECONCILIATION_CRON);
  } finally {
    await connection.close();
  }
});

test('compose: Jira reconciliation repairs missed intake and status drift in PostgreSQL and exposes audit API without duplicates', async () => {
  const { createJiraReconciliationActivities } = await import('../dist/jira-reconciliation-activities.js');
  const { pgJiraReconciliationStore } = await import('../dist/jira-reconciliation-store.js');

  const suffix = Math.floor(1000 + Math.random() * 8999);
  const projectKey = `REC${suffix}`;
  const readyKey = `${projectKey}-1`;
  const driftedKey = `${projectKey}-2`;
  const disengagedKey = `${projectKey}-3`;

  const mockJira = await startMockJiraServer({
    issuesByProject: new Map([
      [projectKey, [
        {
          key: readyKey,
          fields: {
            summary: 'Missed Ready Task',
            description: 'Needs intake via reconciliation',
            status: { name: 'Ready' },
            labels: [],
            [RUN_FIELD]: 1,
            [STEP_FIELD]: null,
          },
        },
        {
          key: driftedKey,
          fields: {
            summary: 'Drifted Active Run',
            description: 'Status drifted back to Ready',
            status: { name: 'Ready' },
            labels: [],
            [RUN_FIELD]: 1,
            [STEP_FIELD]: null,
          },
        },
        {
          key: disengagedKey,
          fields: {
            summary: 'Disengaged Task',
            description: 'Do not touch',
            status: { name: 'Ready' },
            labels: ['disengaged'],
            [RUN_FIELD]: 1,
            [STEP_FIELD]: null,
          },
        },
      ]],
    ]),
    outageQueue: [{ status: 503 }],
  });

  const pool = new Pool({ connectionString: databaseUrl });
  const connection = await Connection.connect({ address: temporalAddress });
  const temporal = new Client({ connection });

  try {
    // Register ready project in project_lifecycle pointing to mock Jira.
    await pool.query(
      `INSERT INTO project_lifecycle (
         project_key, repository, lifecycle_status, intake_enabled, settings,
         workspace_root, credential_namespace, readiness
       ) VALUES ($1, $2, 'ready', true, $3::jsonb, $4, $5, '{"canAcceptWork":true}'::jsonb)
       ON CONFLICT (project_key) DO UPDATE SET
         lifecycle_status = 'ready',
         intake_enabled = true,
         settings = EXCLUDED.settings,
         readiness = EXCLUDED.readiness`,
      [
        projectKey,
        `org/repo-${projectKey.toLowerCase()}`,
        JSON.stringify({ jira: { baseUrl: mockJira.baseUrl, projectKey } }),
        `/tmp/erwin-reconcile-${projectKey.toLowerCase()}`,
        `reconcile-${projectKey.toLowerCase()}`,
      ],
    );

    // Start an active lead workflow for driftedKey (paused at decision gate so it stays RUNNING).
    const driftedRes = await fetch(`${api}/simulations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jiraKey: driftedKey,
        run: 1,
        decision: {
          gate: 'reconcile-drift-gate',
          revision: 'rev-1',
          reason: 'Keep Run active during reconciliation test',
          evidenceUrl: 'https://example.invalid/drift',
          actions: ['approve', 'reject'],
        },
      }),
    });
    assert.equal(driftedRes.status, 202);
    await waitFor(async () => {
      const timeline = await (await fetch(`${api}/runs/${driftedKey}/1`)).json();
      return (timeline.events ?? []).length > 0 ? timeline : null;
    });

    const store = pgJiraReconciliationStore(pool);
    const activities = createJiraReconciliationActivities({
      config: {
        runField: RUN_FIELD,
        stepField: STEP_FIELD,
        temporalUi: 'http://127.0.0.1:8080',
        authorization: 'Basic dGVzdDp0b2tlbg==',
      },
      store,
      temporal,
    });

    // First call hits simulated 503 outage; retry succeeds cleanly.
    await assert.rejects(
      () => activities.reconcileJiraWithTemporal({ trigger: 'compose-outage-test', projectKeys: [projectKey] }),
      /503/,
    );

    // Run two concurrent reconciliations to verify idempotency and no duplicate comments/workflows.
    const [first, second] = await Promise.all([
      activities.reconcileJiraWithTemporal({ trigger: 'compose-concurrent-1', projectKeys: [projectKey] }),
      activities.reconcileJiraWithTemporal({ trigger: 'compose-concurrent-2', projectKeys: [projectKey] }),
    ]);

    assert.equal(first.status, 'succeeded');
    assert.equal(second.status, 'succeeded');

    // Drifted issue was corrected to Awaiting Human (or In Progress while starting) and got exactly 1 comment.
    const driftedIssue = mockJira.state.issuesByProject.get(projectKey).find((i) => i.key === driftedKey);
    assert.ok(['In Progress', 'Awaiting Human'].includes(driftedIssue.fields.status.name));
    assert.equal((mockJira.state.commentsByIssue.get(driftedKey) ?? []).length, 1);

    // Disengaged issue was untouched.
    const disengagedIssue = mockJira.state.issuesByProject.get(projectKey).find((i) => i.key === disengagedKey);
    assert.equal(disengagedIssue.fields.status.name, 'Ready');
    assert.equal((mockJira.state.commentsByIssue.get(disengagedKey) ?? []).length, 0);

    // Verify reconciliation audit API endpoints.
    const runsRes = await fetch(`${api}/reconciliation/jira/runs?limit=10`);
    assert.equal(runsRes.status, 200);
    const runsBody = await runsRes.json();
    assert.ok(runsBody.runs.some((r) => r.reconciliationId === first.reconciliationId));

    const detailRes = await fetch(`${api}/reconciliation/jira/runs/${first.reconciliationId}`);
    assert.equal(detailRes.status, 200);
    const detailBody = await detailRes.json();
    assert.equal(detailBody.run.reconciliationId, first.reconciliationId);
    assert.ok(detailBody.actions.some((a) => a.jiraKey === disengagedKey && a.action === 'skipped-disengaged'));

    // Approve the drifted Run's decision gate so it cleans up.
    await fetch(`${api}/runs/${driftedKey}/1/decisions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        gate: 'reconcile-drift-gate',
        revision: 'rev-1',
        action: 'approve',
        actor: 'compose-test',
        reason: 'Cleanup after reconciliation test',
      }),
    });
  } finally {
    await pool.query('DELETE FROM project_lifecycle WHERE project_key = $1', [projectKey]);
    await connection.close();
    await pool.end();
    await new Promise((r) => mockJira.server.close(r));
  }
});

test('compose: workflow version upgrade keeps active v1 Run pinned while new Runs use v2 and replay passes', async () => {
  const { createActivities } = await import('../dist/activities.js');
  const { decisionStore } = await import('../dist/decision-store.js');
  const { defaultStage1Bundle } = await import('../dist/triage-rules.js');
  const {
    WORKFLOW_UPGRADE_PATCH_ID,
    WORKFLOW_VERSION_V1,
    WORKFLOW_VERSION_V2,
    workflowVersionQueryName,
  } = await import('../dist/workflow-versioning.js');

  const upgradeQueue = `pc-erwin-upgrade-${randomUUID().slice(0, 8)}`;
  const suffix = Math.floor(1000 + Math.random() * 8999);
  const v1Key = `UPG-${suffix}1`;
  const v2Key = `UPG-${suffix}2`;

  // Create a v1 copy of dist/workflows.js where WORKFLOW_UPGRADE_PATCH_ID is unpatched (false),
  // simulating the exact pre-upgrade worker code before rolling out v2.
  const tempDir = await mkdtemp(join(tmpdir(), 'erwin-workflow-v1-'));
  const distDir = resolve('dist');
  const v2WorkflowsPath = join(distDir, 'workflows.js');
  const v1WorkflowsPath = join(tempDir, 'workflows-v1.js');
  const v2Source = await readFile(v2WorkflowsPath, 'utf8');
  const v1Source = v2Source
    .replaceAll('./', `${distDir}/`)
    .replaceAll('workflow_1.patched(workflow_versioning_1.WORKFLOW_UPGRADE_PATCH_ID)', 'false');
  assert.notEqual(v1Source, v2Source, 'Expected v1 workflow fixture to disable WORKFLOW_UPGRADE_PATCH_ID');
  await writeFile(v1WorkflowsPath, v1Source, 'utf8');

  const pool = new Pool({ connectionString: databaseUrl });
  const clientConnection = await Connection.connect({ address: temporalAddress });
  const temporal = new Client({ connection: clientConnection });
  const workerConnection = await NativeConnection.connect({ address: temporalAddress });
  const activities = {
    ...createActivities(pool, () => defaultStage1Bundle()),
    recordHumanDecision: decisionStore(pool).recordHumanDecision,
  };

  let workerV1;
  let workerV1Run;
  let workerV2;
  let workerV2Run;

  try {
    // 1. Start v1 worker and launch an active Run (v1Key) paused at a human decision gate.
    workerV1 = await Worker.create({
      connection: workerConnection,
      taskQueue: upgradeQueue,
      workflowsPath: v1WorkflowsPath,
      activities,
    });
    workerV1Run = workerV1.run();

    const v1Handle = await temporal.workflow.start('lead', {
      taskQueue: upgradeQueue,
      workflowId: `lead/${v1Key}/1`,
      args: [{
        jiraKey: v1Key,
        run: 1,
        decision: {
          gate: 'upgrade-pin-gate',
          revision: 'rev-1',
          reason: 'Pause v1 Run across worker upgrade rollout',
          evidenceUrl: 'https://example.invalid/upgrade-v1',
          actions: ['approve', 'reject'],
        },
      }],
    });

    // Wait until Run A (v1) has executed past workflow start and is actively waiting on the decision gate.
    await waitFor(async () => {
      const version = await v1Handle.query(workflowVersionQueryName);
      const { rows } = await pool.query(
        'SELECT count(*)::int AS n FROM lead_events WHERE jira_key = $1 AND run = 1',
        [v1Key],
      );
      return version.version === WORKFLOW_VERSION_V1 && rows[0].n > 0 ? version : null;
    }, 30_000, 250);

    // 2. Roll out v2 worker: shut down v1 worker and start v2 worker with real dist/workflows.js.
    workerV1.shutdown();
    await workerV1Run;
    workerV1 = undefined;

    workerV2 = await Worker.create({
      connection: workerConnection,
      taskQueue: upgradeQueue,
      workflowsPath: v2WorkflowsPath,
      activities,
    });
    workerV2Run = workerV2.run();

    // 3. Start new Run B (v2Key) on the v2 worker while Run A (v1Key) is still active.
    const v2Handle = await temporal.workflow.start('lead', {
      taskQueue: upgradeQueue,
      workflowId: `lead/${v2Key}/1`,
      args: [{ jiraKey: v2Key, run: 1 }],
    });
    await v2Handle.result();

    // 4. Verify Run A is still pinned to v1 and Run B used v2.
    const v1Version = await v1Handle.query(workflowVersionQueryName);
    assert.deepEqual(v1Version, {
      version: WORKFLOW_VERSION_V1,
      patchId: WORKFLOW_UPGRADE_PATCH_ID,
      patched: false,
    });
    const v2Version = await v2Handle.query(workflowVersionQueryName);
    assert.deepEqual(v2Version, {
      version: WORKFLOW_VERSION_V2,
      patchId: WORKFLOW_UPGRADE_PATCH_ID,
      patched: true,
    });

    // 5. Unblock active Run A and verify it completes cleanly on v2 worker without non-determinism.
    const decisionResult = await v1Handle.executeUpdate('humanDecision', {
      args: [{
        gate: 'upgrade-pin-gate',
        revision: 'rev-1',
        action: 'approve',
        actor: 'upgrade-test',
        reason: 'Resume active v1 Run after v2 rollout',
      }],
    });
    assert.equal(decisionResult.status, 'accepted');
    await v1Handle.result();

    // 6. Verify Run B's v2 version was persisted and exposed via the API, while Run A stayed on v1 (no v2 record).
    const v2ApiRes = await fetch(`${api}/runs/${v2Key}/1/workflow-version`);
    assert.equal(v2ApiRes.status, 200);
    const v2ApiBody = await v2ApiRes.json();
    assert.equal(v2ApiBody.versions[0]?.workflowVersion, WORKFLOW_VERSION_V2);

    const v1ApiRes = await fetch(`${api}/runs/${v1Key}/1/workflow-version`);
    assert.equal(v1ApiRes.status, 200);
    const v1ApiBody = await v1ApiRes.json();
    assert.equal(v1ApiBody.versions.length, 0);

    // 7. Deterministically replay Run A's completed v1 history against v2 dist/workflows.js.
    const v1History = await v1Handle.fetchHistory();
    await Worker.runReplayHistory({ workflowsPath: v2WorkflowsPath }, v1History);
  } finally {
    if (workerV1) {
      workerV1.shutdown();
      await workerV1Run;
    }
    if (workerV2) {
      workerV2.shutdown();
      await workerV2Run;
    }
    await workerConnection.close();
    await clientConnection.close();
    await pool.end();
    await rm(tempDir, { recursive: true, force: true });
  }
});
