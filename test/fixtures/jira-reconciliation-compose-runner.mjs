import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker, bundleWorkflowCode } from '@temporalio/worker';
import { Pool } from 'pg';

const mode = process.env.TEST_MODE;
const api = process.env.API_URL ?? 'http://api:3000';
const temporalAddress = process.env.TEMPORAL_ADDRESS ?? 'temporal:7233';
const databaseUrl = process.env.DATABASE_URL ?? 'postgresql://erwin:local-postgres@postgres:5432/erwin';
const RUN_FIELD = 'customfield_10001';
const STEP_FIELD = 'customfield_10002';
const SUPERVISOR = 'U_COMPOSE_TEST';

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
    loseOneComment: Boolean(initialState.loseOneComment),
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

    if (url.pathname.endsWith('/rest/api/3/search/jql') && (req.method === 'GET' || req.method === 'POST')) {
      const jql = req.method === 'GET' ? (url.searchParams.get('jql') ?? '') : String(body.jql ?? '');
      const match = jql.match(/project\s*=\s*"([^"]+)"/);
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
        const comments = state.commentsByIssue.get(key) ?? [];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ comments, total: comments.length, startAt: 0, maxResults: 100 }));
        return;
      }
      if (req.method === 'POST') {
        state.commentPosts++;
        const id = `c-${state.commentPosts}`;
        const list = state.commentsByIssue.get(key) ?? [];
        list.push({ id, body: body.body, properties: body.properties ?? [] });
        state.commentsByIssue.set(key, list);
        if (state.loseOneComment) { state.loseOneComment=false; res.destroy(); return; }
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id }));
        return;
      }
    }

    const issueMatch = url.pathname.match(/\/rest\/api\/3\/issue\/([^/]+)$/);
    if (issueMatch) {
      const key = decodeURIComponent(issueMatch[1]);
      if (req.method === 'GET') {
        for (const list of state.issuesByProject.values()) {
          const issue = list.find((i) => i.key === key);
          if (issue) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(issue));
            return;
          }
        }
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.method === 'PUT') {
        for (const list of state.issuesByProject.values()) {
          const issue = list.find((i) => i.key === key);
          if (issue && body.fields) Object.assign(issue.fields, body.fields);
        }
        res.writeHead(204);
        res.end();
        return;
      }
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

async function runReconciliationTest() {
  const { createActivities } = await import('/app/dist/activities.js');
  const { decisionStore } = await import('/app/dist/decision-store.js');
  const { decisionUpdateName } = await import('/app/dist/human-decision.js');
  const { createJiraReconciliationActivities } = await import('/app/dist/jira-reconciliation-activities.js');
  const { pgJiraReconciliationStore } = await import('/app/dist/jira-reconciliation-store.js');
  const { defaultStage1Bundle } = await import('/app/dist/triage-rules.js');

  const suffix = Math.floor(1000 + Math.random() * 8999);
  const projectKey = `REC${suffix}`;
  const readyKey = `${projectKey}-1`;
  const driftedKey = `${projectKey}-2`;
  const disengagedKey = `${projectKey}-3`;
  const backlogKey = `${projectKey}-4`;
  const testQueue = `pc-erwin-reconcile-${randomUUID().slice(0, 8)}`;

  let mockJira;
  let pool;
  let connection;
  let workerConnection;
  let worker;
  let workerRun;

  try {
    mockJira = await startMockJiraServer({
      issuesByProject: new Map([
        [projectKey, [
          {
            key: readyKey,
            fields: {
              summary: 'Missed Ready Task',
              project: { key: projectKey },
              created: new Date().toISOString(),
              description: 'Needs intake via reconciliation',
              status: { name: 'Ready' },
              labels: [],
              [RUN_FIELD]: null,
              [STEP_FIELD]: null,
            },
          },
          {
            key: driftedKey,
            fields: {
              summary: 'Drifted Active Run',
              project: { key: projectKey },
              description: '',
              status: { name: 'Ready' },
              labels: [],
              [RUN_FIELD]: 1,
              [STEP_FIELD]: null,
            },
          },
          {
            key: backlogKey,
            fields: {
              summary: 'Existing Ready backlog',
              project: { key: projectKey },
              created: '2020-01-01T00:00:00Z',
              status: { name: 'Ready' },
              labels: [],
              [RUN_FIELD]: null,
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
      loseOneComment: true,
    });

    pool = new Pool({ connectionString: databaseUrl });
    connection = await Connection.connect({ address: temporalAddress });
    const temporal = new Client({ connection });
    workerConnection = await NativeConnection.connect({ address: temporalAddress });

    const activities = {
      ...createActivities(pool, () => defaultStage1Bundle()),
      recordHumanDecision: decisionStore(pool).recordHumanDecision,
      notifyHumanDecision: async () => {},
    };
    worker = await Worker.create({
      connection: workerConnection,
      taskQueue: testQueue,
      workflowsPath: '/app/dist/workflows.js',
      activities,
    });
    workerRun = worker.run();

    await pool.query(
      `INSERT INTO project_lifecycle (
         project_key, repository, lifecycle_status, intake_enabled, settings,
         workspace_root, credential_namespace, readiness, created_at
       ) VALUES ($1, $2, 'ready', true, $3::jsonb, $4, $5, '{"canAcceptWork":true}'::jsonb, clock_timestamp() - interval '1 day')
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

    const driftedHandle = await temporal.workflow.start('lead', {
      taskQueue: testQueue,
      workflowId: `lead/${driftedKey}/1`,
      args: [{
        jiraKey: driftedKey,
        run: 1,
        decision: {
          gate: 'reconcile-drift-gate',
          revision: 'rev-1',
          reason: 'Keep Run active during reconciliation test',
          evidenceUrl: 'https://example.invalid/drift',
          actions: ['approve', 'reject'],
        },
      }, SUPERVISOR],
    });

    await waitFor(async () => {
      const { rows } = await pool.query(
        'SELECT count(*)::int AS n FROM human_decision_requests WHERE jira_key = $1 AND run = 1',
        [driftedKey],
      );
      return rows[0].n > 0 ? rows[0].n : null;
    });

    const store = pgJiraReconciliationStore(pool);
    const managedProjects = await store.listManagedProjects();
    const targetProjects = managedProjects.filter((p) => p.projectKey === projectKey);
    assert.equal(targetProjects.length, 1, `Expected ${projectKey} in listManagedProjects`);

    const reconcileActivities = createJiraReconciliationActivities({
      config: {
        runField: RUN_FIELD,
        stepField: STEP_FIELD,
        temporalUi: 'http://127.0.0.1:8080',
        authorization: 'Basic dGVzdDp0b2tlbg==',
      },
      store: {
        ...store,
        listManagedProjects: async () => targetProjects,
      },
      temporal,
    });

    await assert.rejects(
      () => reconcileActivities.reconcileJiraWithTemporal({ trigger: 'compose-outage-test', projectKeys: [projectKey] }),
      /503/,
    );

    const [first, second] = await Promise.all([
      reconcileActivities.reconcileJiraWithTemporal({ trigger: 'compose-concurrent-1', projectKeys: [projectKey] }),
      reconcileActivities.reconcileJiraWithTemporal({ trigger: 'compose-concurrent-2', projectKeys: [projectKey] }),
    ]);

    assert.equal(first.status, 'succeeded');
    assert.equal(second.status, 'succeeded');
    assert.equal(mockJira.state.loseOneComment,false,'one synthetic committed comment lost its acknowledgement');
    const progressAudits = await Promise.all([store.getRunWithActions(first.reconciliationId),store.getRunWithActions(second.reconciliationId)]);
    assert.ok(progressAudits.some(entry => entry?.actions.some(action=>action.action==='tracker-progress-pending')),
      'PostgreSQL persists the new ancillary progress audit value');
    const allocatedIssue = mockJira.state.issuesByProject.get(projectKey).find(i => i.key === readyKey);
    assert.equal(allocatedIssue.fields[RUN_FIELD], 1);

    const driftedIssue = mockJira.state.issuesByProject.get(projectKey).find((i) => i.key === driftedKey);
    assert.ok(['In Progress', 'Awaiting Human'].includes(driftedIssue.fields.status.name));
    const progress = mockJira.state.commentsByIssue.get(driftedKey) ?? [];
    const markers = progress.map(c => c.properties.find(p => p.key === 'pc-erwin-step-v1')?.value);
    assert.ok(markers.length > 1, 'Every reached workflow step receives distinct history');
    assert.ok(markers.every(m => m?.workflowId === `lead/${driftedKey}/1`));
    assert.equal(new Set(markers.map(m => m.stepNumber)).size, markers.length);
    assert.equal(new Set(markers.map(m => m.taskId)).size, 1);

    const originalBacklog = mockJira.state.issuesByProject.get(projectKey).find(i => i.key === backlogKey);
    assert.equal(originalBacklog.fields[RUN_FIELD], null, 'Unapproved existing backlog must stay unnumbered');
    const backlog = await store.listBacklogCandidates(projectKey);
    const candidate = backlog.find(entry => entry.jiraKey === backlogKey);
    assert.ok(candidate, 'Observed backlog can be shown to the Project administrator');
    const approved = await store.approveBacklogCandidates(projectKey, [candidate.actionId], 'admin@example.test');
    assert.equal(approved.length, 1);
    const repeated = await store.approveBacklogCandidates(projectKey, [candidate.actionId], 'other@example.test');
    assert.equal(repeated[0].approvedBy, 'admin@example.test');
    assert.deepEqual(await store.approveBacklogCandidates('OTHER', [candidate.actionId], 'admin@example.test'), []);
    assert.equal(await store.withAllocationLock(backlogKey, null, evidence => Promise.resolve(evidence.backlogApproved)), true);
    assert.equal(await store.withAllocationLock(backlogKey, 2, evidence => Promise.resolve(evidence.backlogApproved)), false);
    // Two workers (or a delayed signed webhook) use the same advisory-lock and
    // unique previous-Run ledger; a reconstructed event is committed only once.
    const recoveryKey = `${projectKey}-999`;
    await pool.query('INSERT INTO lead_dispatches (jira_key, run, workflow_id) VALUES ($1, 1, $2)',
      [recoveryKey, `jira-lead/${recoveryKey}/1`]);
    const candidateEvent = { eventId: randomUUID(), actor: 'mock-operator',
      fromStatus: 'Failed', toStatus: 'Ready', occurredAt: new Date().toISOString() };
    const recordRecovered = () => store.withAllocationLock(recoveryKey, 1, (_evidence, reserve) => reserve(candidateEvent));
    const reservations = await Promise.all([recordRecovered(), recordRecovered()]);
    assert.deepEqual(reservations.sort(), [false, true]);
    const ledger = await pool.query('SELECT previous_run, allocated_run FROM jira_task_reopens WHERE jira_key = $1', [recoveryKey]);
    assert.deepEqual(ledger.rows, [{ previous_run: 1, allocated_run: 2 }]);
    const audit = await pool.query("SELECT count(*)::int AS n FROM run_recovery_events WHERE jira_key = $1 AND event_type = 'jira-reopen-allocated'", [recoveryKey]);
    assert.equal(audit.rows[0].n, 1);
    // The worker can have all pool slots occupied by correction callbacks. The
    // marker and comment reservation must use the already checked-out connection,
    // but remain visible to an independent webhook/observer before Jira POST.
    const smallPool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 1000 });
    const smallStore = pgJiraReconciliationStore(smallPool);
    const correctionKey = `${projectKey}-998`;
    const correctionRun = { jiraKey: correctionKey, run: 1,
      workflowId: `jira-lead/${correctionKey}/1`, executionId: randomUUID() };
    try {
      await pool.query('INSERT INTO jira_runs (jira_key, run, execution_id) VALUES ($1, 1, $2)',
        [correctionKey, correctionRun.executionId]);
      const first = smallStore.withCorrectionLock(correctionKey, async (pending, scoped) => {
        assert.equal(pending, null);
        await scoped.recordCorrection({ ...correctionRun, fromStatus: 'Ready', toStatus: 'In Progress' });
        assert.equal(await scoped.reserveComment(correctionRun), true);
        const visible = await pool.query('SELECT comment_reserved FROM jira_runs WHERE jira_key = $1 AND run = 1', [correctionKey]);
        assert.equal(visible.rows[0].comment_reserved, true);
        const marker = await pool.query('SELECT from_status FROM jira_status_corrections WHERE jira_key = $1', [correctionKey]);
        assert.equal(marker.rows[0].from_status, 'Ready');
        throw new Error('simulated ambiguous Jira POST failure');
      });
      const second = smallStore.withCorrectionLock(correctionKey, async (_, scoped) => {
        assert.equal(await scoped.reserveComment(correctionRun), false);
        await scoped.releaseComment(correctionRun);
        assert.equal(await scoped.reserveComment(correctionRun), true);
      });
      const attempts = await Promise.allSettled([first, second]);
      assert.match(attempts[0].reason.message, /ambiguous Jira POST/);
      assert.equal(attempts[1].status, 'fulfilled');
    } finally { await smallPool.end(); }
    const disengagedIssue = mockJira.state.issuesByProject.get(projectKey).find((i) => i.key === disengagedKey);
    assert.equal(disengagedIssue.fields.status.name, 'Ready');
    assert.equal((mockJira.state.commentsByIssue.get(disengagedKey) ?? []).length, 0);

    const authHeaders = { authorization: `Bearer ${process.env.ERWIN_TEST_SERVICE_TOKEN || 'local-erwin-service-token'}` };
    const runsRes = await fetch(`${api}/reconciliation/jira/runs?limit=10`, { headers: authHeaders });
    assert.equal(runsRes.status, 200);
    const runsBody = await runsRes.json();
    assert.ok(runsBody.runs.some((r) => r.reconciliationId === first.reconciliationId));

    const detailRes = await fetch(`${api}/reconciliation/jira/runs/${first.reconciliationId}`, { headers: authHeaders });
    assert.equal(detailRes.status, 200);
    const detailBody = await detailRes.json();
    assert.equal(detailBody.run.reconciliationId, first.reconciliationId);
    assert.ok(detailBody.actions.some((a) => a.jiraKey === disengagedKey && a.action === 'skipped-disengaged'));

    const verifyHistoricalRepair = async () => {
      driftedIssue.fields.status.name = 'Done';
      const reconcile = () => reconcileActivities.reconcileJiraWithTemporal({ trigger: 'compose-repair', projectKeys: [projectKey] });
      const listRepairs = async (status) => {
        const res = await fetch(`${api}/reconciliation/jira/repairs?status=${status}`, { headers: authHeaders });
        assert.equal(res.status, 200);
        return (await res.json()).repairs.filter((repair) => repair.jiraKey === driftedKey);
      };
      const approve = (repairIds) => fetch(`${api}/reconciliation/jira/repairs/approve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders },
        body: JSON.stringify({ repairIds, actor: SUPERVISOR }),
      });

      await reconcile();
      await reconcile();
      const pending = await listRepairs('pending');
      assert.equal(pending.length, 1);
      assert.equal(pending[0].fromStatus, 'Done');
      assert.equal(pending[0].toStatus, 'Failed');
      assert.equal(driftedIssue.fields.status.name, 'Done', 'A preview must not change Jira');

      assert.equal((await approve([pending[0].repairId])).status, 200);
      assert.equal((await approve([pending[0].repairId])).status, 409);
      await reconcile();
      await reconcile();
      assert.equal(driftedIssue.fields.status.name, 'Failed');
      assert.equal((await listRepairs('applied')).length, 1);
      assert.equal((await listRepairs('pending')).length, 0);
      assert.equal(mockJira.state.transitions.filter((t) => t.key === driftedKey && t.to === 'Failed').length, 1);
      const latest = await temporal.workflow.getHandle(`lead/${driftedKey}/1`).describe();
      assert.equal(latest.runId, driftedHandle.firstExecutionRunId, 'A repair must not start a new Run');

      const { pgRunRecoveryStore } = await import('/app/dist/run-recovery-store.js');
      const controlPool = new Pool({ connectionString: 'postgresql://control_writer:local-control-writer@postgres:5432/erwin' });
      try {
        const recovery = pgRunRecoveryStore(controlPool);
        const webhook = { jiraKey: driftedKey, run: 1, fromStatus: 'Done', toStatus: 'Failed' };
        assert.equal(await recovery.consumeReconcilerCorrection({ ...webhook, eventId: 'evt-1' }), true);
        assert.equal(await recovery.consumeReconcilerCorrection({ ...webhook, eventId: 'evt-1' }), true);
        assert.equal(await recovery.consumeReconcilerCorrection({ ...webhook, eventId: 'evt-2' }), false);
      } finally {
        await controlPool.end();
      }
    };

    const decisionResult = await driftedHandle.executeUpdate(decisionUpdateName, {
      args: [{
        jiraKey: driftedKey,
        run: 1,
        executionId: driftedHandle.firstExecutionRunId,
        gate: 'reconcile-drift-gate',
        revision: 'rev-1',
        actor: SUPERVISOR,
        action: 'approve',
        reason: 'Cleanup after reconciliation test',
      }],
    });
    assert.equal(decisionResult.status, 'accepted');
    await driftedHandle.result();
    await verifyHistoricalRepair();
    console.log('RECONCILIATION_COMPOSE_OK');
  } finally {
    if (worker) {
      worker.shutdown();
      await workerRun;
    }
    if (pool) {
      await pool.query('DELETE FROM project_lifecycle WHERE project_key = $1', [projectKey]).catch(() => {});
      await pool.end();
    }
    if (workerConnection) await workerConnection.close();
    if (connection) await connection.close();
    if (mockJira) await new Promise((r) => mockJira.server.close(r));
  }
}

async function runWorkflowUpgradeTest() {
  const { createActivities } = await import('/app/dist/activities.js');
  const { decisionStore } = await import('/app/dist/decision-store.js');
  const { decisionUpdateName } = await import('/app/dist/human-decision.js');
  const { defaultStage1Bundle } = await import('/app/dist/triage-rules.js');
  const {
    WORKFLOW_UPGRADE_PATCH_ID,
    WORKFLOW_VERSION_V1,
    WORKFLOW_VERSION_V2,
    workflowVersionQueryName,
  } = await import('/app/dist/workflow-versioning.js');

  const upgradeQueue = `pc-erwin-upgrade-${randomUUID().slice(0, 8)}`;
  const suffix = Math.floor(1000 + Math.random() * 8999);
  const v1Key = `UPG-${suffix}1`;
  const v2Key = `UPG-${suffix}2`;

  const tempDir = await mkdtemp(join(tmpdir(), 'erwin-workflow-v1-'));
  const distDir = resolve('/app/dist');
  const v2WorkflowsPath = join(distDir, 'workflows.js');
  const v1WorkflowsPath = join(tempDir, 'workflows-v1.js');

  let pool;
  let clientConnection;
  let workerConnection;
  let workerV1;
  let workerV1Run;
  let workerV2;
  let workerV2Run;

  try {
    const v2Source = await readFile(v2WorkflowsPath, 'utf8');
    const v1Source = v2Source
      .replaceAll('require("./', `require("${distDir}/`)
      .replaceAll('(0, workflow_1.patched)(workflow_versioning_1.WORKFLOW_UPGRADE_PATCH_ID)', 'false');
    assert.notEqual(v1Source, v2Source, 'Expected v1 workflow fixture to disable WORKFLOW_UPGRADE_PATCH_ID');
    await writeFile(v1WorkflowsPath, v1Source, 'utf8');

    pool = new Pool({ connectionString: databaseUrl });
    clientConnection = await Connection.connect({ address: temporalAddress });
    const temporal = new Client({ connection: clientConnection });
    workerConnection = await NativeConnection.connect({ address: temporalAddress });

    const activities = {
      ...createActivities(pool, () => defaultStage1Bundle()),
      recordHumanDecision: decisionStore(pool).recordHumanDecision,
      notifyHumanDecision: async () => {},
    };

    const v1Bundle = await bundleWorkflowCode({
      workflowsPath: v1WorkflowsPath,
      webpackConfigHook: (config) => ({
        ...config,
        resolve: {
          ...config.resolve,
          modules: ['/app/node_modules', ...(config.resolve?.modules ?? ['node_modules'])],
        },
      }),
    });

    workerV1 = await Worker.create({
      connection: workerConnection,
      taskQueue: upgradeQueue,
      workflowBundle: v1Bundle,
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
      }, SUPERVISOR],
    });

    await waitFor(async () => {
      const version = await v1Handle.query(workflowVersionQueryName);
      const { rows } = await pool.query(
        'SELECT count(*)::int AS n FROM human_decision_requests WHERE jira_key = $1 AND run = 1',
        [v1Key],
      );
      return version.version === WORKFLOW_VERSION_V1 && rows[0].n > 0 ? version : null;
    }, 30_000, 250);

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

    const v2Handle = await temporal.workflow.start('lead', {
      taskQueue: upgradeQueue,
      workflowId: `lead/${v2Key}/1`,
      args: [{ jiraKey: v2Key, run: 1 }],
    });
    await v2Handle.result();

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

    const decisionResult = await v1Handle.executeUpdate(decisionUpdateName, {
      args: [{
        jiraKey: v1Key,
        run: 1,
        executionId: v1Handle.firstExecutionRunId,
        gate: 'upgrade-pin-gate',
        revision: 'rev-1',
        actor: SUPERVISOR,
        action: 'approve',
        reason: 'Resume active v1 Run after v2 rollout',
      }],
    });
    assert.equal(decisionResult.status, 'accepted');
    await v1Handle.result();

    const authHeaders = { authorization: `Bearer ${process.env.ERWIN_TEST_SERVICE_TOKEN || 'local-erwin-service-token'}` };
    const v2ApiRes = await fetch(`${api}/runs/${v2Key}/1/workflow-version`, { headers: authHeaders });
    assert.equal(v2ApiRes.status, 200);
    const v2ApiBody = await v2ApiRes.json();
    assert.equal(v2ApiBody.recorded[0]?.workflowVersion, WORKFLOW_VERSION_V2);
    assert.equal(v2ApiBody.live?.version, WORKFLOW_VERSION_V2);

    const v1ApiRes = await fetch(`${api}/runs/${v1Key}/1/workflow-version`, { headers: authHeaders });
    assert.equal(v1ApiRes.status, 200);
    const v1ApiBody = await v1ApiRes.json();
    assert.equal(v1ApiBody.recorded.length, 0);
    assert.equal(v1ApiBody.live?.version, WORKFLOW_VERSION_V1);

    const v1History = await v1Handle.fetchHistory();
    await Worker.runReplayHistory({ workflowsPath: v2WorkflowsPath }, v1History);
    console.log('WORKFLOW_UPGRADE_COMPOSE_OK');
  } finally {
    if (workerV1) {
      workerV1.shutdown();
      await workerV1Run;
    }
    if (workerV2) {
      workerV2.shutdown();
      await workerV2Run;
    }
    if (workerConnection) await workerConnection.close();
    if (clientConnection) await clientConnection.close();
    if (pool) await pool.end();
    await rm(tempDir, { recursive: true, force: true });
  }
}

if (mode === 'reconciliation') {
  await runReconciliationTest();
} else if (mode === 'upgrade') {
  await runWorkflowUpgradeTest();
} else {
  throw new Error(`Unknown TEST_MODE: ${mode}`);
}
