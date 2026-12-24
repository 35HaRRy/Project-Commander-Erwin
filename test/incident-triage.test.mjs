import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import Fastify from 'fastify';

async function startFixtureServer(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : null);
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function sampleSignal(overrides = {}) {
  return {
    projectKey: 'DEMO',
    signalId: 'sig-2026-12-24-001',
    service: 'checkout-api',
    environment: 'production',
    severity: 'critical',
    urgent: true,
    errorType: 'DatabaseConnectionPoolExhausted',
    message: 'FATAL: remaining connection slots are reserved for replication roles (pool 50/50)',
    stackTrace: 'at Pool.connect (pg/lib/pool.js:112)\nat createOrder (src/checkout/orders.ts:84)',
    occurredAt: '2026-12-24T11:30:00.000Z',
    sourceUrl: 'https://alerts.example.test/incidents/sig-001',
    metadata: { deployRevision: 'a1b2c3d4', httpStatus: '503', errorRate: '18.4%' },
    ...overrides,
  };
}

test('Ops-triage permissions allow read-only telemetry actions and deny production writes with audit trail', async () => {
  const {
    OPS_TRIAGE_READ_ONLY_ACTIONS,
    OpsTriagePermissionError,
    createOpsTriageToolbox,
    enforceOpsTriagePermission,
  } = await import('../dist/incident-triage.js');

  assert.ok(OPS_TRIAGE_READ_ONLY_ACTIONS.includes('read:logs'));
  assert.ok(OPS_TRIAGE_READ_ONLY_ACTIONS.includes('read:metrics'));
  assert.ok(OPS_TRIAGE_READ_ONLY_ACTIONS.includes('read:deploy-history'));
  assert.ok(OPS_TRIAGE_READ_ONLY_ACTIONS.includes('read:service-health'));

  const audit = [];
  const now = () => new Date('2026-12-24T11:31:00.000Z');
  const allowed = enforceOpsTriagePermission('read:logs', 'checkout-api', audit, now);
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.action, 'read:logs');

  for (const forbidden of ['write:production', 'write:database', 'restart:service', 'deploy:rollback', 'unknown:action']) {
    assert.throws(
      () => enforceOpsTriagePermission(forbidden, 'production/checkout-api', audit, now),
      (error) => {
        assert.ok(error instanceof OpsTriagePermissionError);
        assert.equal(error.code, 'ops-triage-write-denied');
        assert.equal(error.action, forbidden);
        return true;
      },
    );
  }

  let writeInvoked = false;
  const toolbox = createOpsTriageToolbox({
    now,
    telemetry: {
      async readLogs() {
        return [{ kind: 'log', title: 'Checkout pool exhaustion log', summary: '50/50 connections active for 95s', observedAt: '2026-12-24T11:30:05.000Z' }];
      },
    },
  });

  const logs = await toolbox.readLogs('checkout-api', 'pool exhausted');
  assert.equal(logs.length, 1);

  assert.throws(
    () => toolbox.executeAction('write:production', 'production/checkout-api/config', () => {
      writeInvoked = true;
    }),
    OpsTriagePermissionError,
  );
  assert.equal(writeInvoked, false);
  const deniedEntries = toolbox.auditLog().filter((entry) => !entry.allowed);
  assert.equal(deniedEntries.length, 1);
  assert.equal(deniedEntries[0].action, 'write:production');
  assert.match(deniedEntries[0].reason, /read-only/i);
});

test('triageIncident investigates read-only, denies attempted production write, attaches root-cause summary and evidence, creates disengaged Jira bug Task, and sends urgent Slack', async () => {
  const {
    triageIncident,
  } = await import('../dist/incident-triage.js');
  const { inMemoryIncidentTriageStore } = await import('../dist/incident-triage-store.js');
  const { agentTaskIntakeEligible } = await import('../dist/agent-task-proposals.js');

  const createdIssues = [];
  const ensuredKeys = [];
  const urgentNotifications = [];
  let productionWriteCalled = false;

  const store = inMemoryIncidentTriageStore();
  const result = await triageIncident(sampleSignal(), {
    store,
    supervisor: 'U0SUPERVISOR',
    now: () => new Date('2026-12-24T11:32:00.000Z'),
    telemetry: {
      async readLogs() {
        return [{
          kind: 'log',
          title: 'PostgreSQL pool saturation',
          summary: 'checkout-api exhausted all 50 pool connections 4 minutes after deploy a1b2c3d4',
          url: 'https://logs.example.test/query/pool-saturation',
          observedAt: '2026-12-24T11:30:10.000Z',
        }];
      },
      async readMetrics() {
        return [{
          kind: 'metric',
          title: 'HTTP 503 error rate spike',
          summary: 'checkout-api 503 rate jumped from 0.1% to 18.4% at 11:29 UTC',
          url: 'https://metrics.example.test/checkout-503',
          observedAt: '2026-12-24T11:30:12.000Z',
        }];
      },
      async readDeployHistory() {
        return [{
          kind: 'deploy',
          title: 'Recent deploy a1b2c3d4',
          summary: 'Deployed commit a1b2c3d4 to production at 11:26 UTC',
          observedAt: '2026-12-24T11:26:00.000Z',
        }];
      },
    },
    investigate: async (signal, toolbox) => {
      const logs = await toolbox.readLogs(signal.service, signal.errorType);
      const metrics = await toolbox.readMetrics(signal.service, 'error_rate');
      const deploys = await toolbox.readDeployHistory(signal.service);
      // Simulate an attempted production write during investigation; Ops-triage permissions must block it.
      try {
        toolbox.executeAction('restart:service', `production/${signal.service}`, () => {
          productionWriteCalled = true;
        });
      } catch {
        // Expected OpsTriagePermissionError; investigation continues read-only.
      }
      return {
        rootCauseSummary: 'Deploy a1b2c3d4 leaked PostgreSQL connections in createOrder, exhausting the 50-connection pool and causing 18.4% HTTP 503 errors.',
        evidence: [...logs, ...metrics, ...deploys],
        proposedTitle: `[Incident] ${signal.service}: ${signal.errorType}`,
      };
    },
    jira: {
      async searchSimilar() { return []; },
      async createBugProposal(input) {
        createdIssues.push(input);
        return { key: 'DEMO-430', url: 'https://jira.example.test/browse/DEMO-430' };
      },
      async ensureProposalState(key) {
        ensuredKeys.push(key);
        return { status: 'Awaiting Human', labels: ['bug', 'disengaged', 'pc-erwin-ops-triage'], url: 'https://jira.example.test/browse/DEMO-430' };
      },
    },
    urgentNotifier: {
      async notifyUrgent(input) {
        urgentNotifications.push(input);
      },
    },
  });

  assert.equal(productionWriteCalled, false);
  assert.equal(result.status, 'proposed');
  assert.equal(result.proposalStatus, 'created');
  assert.equal(result.proposedTaskKey, 'DEMO-430');
  assert.equal(result.proposedTaskStatus, 'Awaiting Human');
  assert.ok(result.proposedTaskLabels.includes('disengaged'));
  assert.equal(agentTaskIntakeEligible({ status: result.proposedTaskStatus, labels: result.proposedTaskLabels }), false);

  assert.match(result.rootCauseSummary, /a1b2c3d4/);
  assert.ok(result.evidence.length >= 3);
  assert.equal(result.deniedWriteCount, 1);
  assert.ok(result.permissionAudit.some((entry) => entry.action === 'restart:service' && entry.allowed === false));
  assert.ok(result.permissionAudit.some((entry) => entry.action === 'read:logs' && entry.allowed === true));

  assert.equal(createdIssues.length, 1);
  assert.equal(createdIssues[0].issueType, 'Bug');
  assert.ok(createdIssues[0].labels.includes('disengaged'));
  assert.ok(createdIssues[0].labels.includes('bug'));
  assert.ok(createdIssues[0].labels.includes('pc-erwin-ops-triage'));
  assert.ok(createdIssues[0].labels.some((label) => label.startsWith('pce-incident-')));
  assert.match(createdIssues[0].rootCauseSummary, /a1b2c3d4/);
  assert.ok(createdIssues[0].evidence.length >= 3);
  assert.deepEqual(ensuredKeys, ['DEMO-430']);

  assert.equal(urgentNotifications.length, 1);
  assert.equal(urgentNotifications[0].supervisor, 'U0SUPERVISOR');
  assert.equal(urgentNotifications[0].taskKey, 'DEMO-430');
  assert.equal(urgentNotifications[0].deniedWriteCount, 1);
  assert.ok(result.urgentSlackNotifiedAt);
});

test('triageIncident avoids duplicate Jira proposals on redelivered signalId, repeated incident fingerprint, and similar existing Jira Task', async () => {
  const { triageIncident } = await import('../dist/incident-triage.js');
  const { inMemoryIncidentTriageStore } = await import('../dist/incident-triage-store.js');

  const store = inMemoryIncidentTriageStore();
  let createCalls = 0;
  let slackCalls = 0;
  const jira = {
    async searchSimilar() { return []; },
    async createBugProposal() {
      createCalls += 1;
      return { key: `DEMO-${500 + createCalls}`, url: `https://jira.example.test/browse/DEMO-${500 + createCalls}` };
    },
    async ensureProposalState(key) {
      return { status: 'Awaiting Human', labels: ['bug', 'disengaged', 'pc-erwin-ops-triage'], url: `https://jira.example.test/browse/${key}` };
    },
  };
  const urgentNotifier = {
    async notifyUrgent() { slackCalls += 1; },
  };
  const deps = { store, jira, urgentNotifier, supervisor: 'U0SUPERVISOR' };

  // First signal creates DEMO-501 and sends urgent Slack once
  const first = await triageIncident(sampleSignal({ signalId: 'sig-dup-1' }), deps);
  assert.equal(first.status, 'proposed');
  assert.equal(first.proposedTaskKey, 'DEMO-501');
  assert.equal(createCalls, 1);
  assert.equal(slackCalls, 1);

  // Exact signalId redelivery returns existing record without extra Jira or Slack calls
  const redelivered = await triageIncident(sampleSignal({ signalId: 'sig-dup-1' }), deps);
  assert.equal(redelivered.incidentId, first.incidentId);
  assert.equal(redelivered.proposedTaskKey, 'DEMO-501');
  assert.equal(createCalls, 1);
  assert.equal(slackCalls, 1);

  // Second signalId for the same underlying incident reuses DEMO-501 without creating a duplicate Jira Task
  const sameFingerprint = await triageIncident(sampleSignal({
    signalId: 'sig-dup-2',
    occurredAt: '2026-12-24T11:35:00.000Z',
  }), deps);
  assert.equal(sameFingerprint.status, 'duplicate');
  assert.equal(sameFingerprint.proposalStatus, 'existing');
  assert.equal(sameFingerprint.proposedTaskKey, 'DEMO-501');
  assert.equal(createCalls, 1);

  // Fresh store where Jira already has a similar existing Task for the same environment avoids creating a duplicate
  let freshCreateCalls = 0;
  const similarResult = await triageIncident(sampleSignal({
    signalId: 'sig-similar-1',
    urgent: false,
    severity: 'medium',
  }), {
    store: inMemoryIncidentTriageStore(),
    supervisor: 'U0SUPERVISOR',
    jira: {
      async searchSimilar() {
        return [{
          key: 'DEMO-412',
          title: '[Incident] checkout-api (production): DatabaseConnectionPoolExhausted',
          status: 'Awaiting Human',
          labels: ['bug', 'disengaged'],
          url: 'https://jira.example.test/browse/DEMO-412',
        }];
      },
      async createBugProposal() {
        freshCreateCalls += 1;
        return { key: 'DEMO-999' };
      },
      async ensureProposalState() {
        return { status: 'Awaiting Human', labels: ['bug', 'disengaged'] };
      },
    },
    urgentNotifier: {
      async notifyUrgent() { throw new Error('Non-urgent signal must not send urgent Slack'); },
    },
  });
  assert.equal(freshCreateCalls, 0);
  assert.equal(similarResult.status, 'duplicate');
  assert.equal(similarResult.proposalStatus, 'existing');
  assert.equal(similarResult.proposedTaskKey, 'DEMO-412');

  // A staging Jira Task must NOT suppress a production incident's proposal
  let prodCreateCalls = 0;
  const prodResult = await triageIncident(sampleSignal({
    signalId: 'sig-prod-vs-staging',
    environment: 'production',
    urgent: false,
    severity: 'high',
  }), {
    store: inMemoryIncidentTriageStore(),
    supervisor: 'U0SUPERVISOR',
    jira: {
      async searchSimilar() {
        return [{
          key: 'DEMO-413',
          title: '[Incident] checkout-api (staging): DatabaseConnectionPoolExhausted',
          status: 'Awaiting Human',
          labels: ['bug', 'disengaged'],
          url: 'https://jira.example.test/browse/DEMO-413',
        }];
      },
      async createBugProposal() {
        prodCreateCalls += 1;
        return { key: 'DEMO-414', url: 'https://jira.example.test/browse/DEMO-414' };
      },
      async ensureProposalState() {
        return { status: 'Awaiting Human', labels: ['bug', 'disengaged'], url: 'https://jira.example.test/browse/DEMO-414' };
      },
    },
  });
  assert.equal(prodCreateCalls, 1);
  assert.equal(prodResult.status, 'proposed');
  assert.equal(prodResult.proposedTaskKey, 'DEMO-414');
  assert.equal(similarResult.proposedTaskKey, 'DEMO-412');
  assert.equal(similarResult.urgentSlackNotifiedAt, null);
});

test('triageIncident recovers from uncertain Jira create without creating a duplicate Task', async () => {
  const {
    UncertainIncidentJiraError,
    triageIncident,
  } = await import('../dist/incident-triage.js');
  const { inMemoryIncidentTriageStore } = await import('../dist/incident-triage-store.js');

  const store = inMemoryIncidentTriageStore();
  let createdFingerprintLabel = null;
  let createAttempts = 0;
  const jira = {
    async searchSimilar({ fingerprint }) {
      if (!createdFingerprintLabel) return [];
      return [{
        key: 'DEMO-610',
        title: '[Incident] checkout-api: DatabaseConnectionPoolExhausted',
        status: 'Awaiting Human',
        labels: ['bug', 'disengaged', `pce-incident-${fingerprint}`],
        url: 'https://jira.example.test/browse/DEMO-610',
      }];
    },
    async createBugProposal(input) {
      createAttempts += 1;
      createdFingerprintLabel = input.labels.find((label) => label.startsWith('pce-incident-'));
      throw new UncertainIncidentJiraError('Jira HTTP 503 after write');
    },
    async ensureProposalState(key) {
      return {
        status: 'Awaiting Human',
        labels: ['bug', 'disengaged', createdFingerprintLabel],
        url: `https://jira.example.test/browse/${key}`,
      };
    },
  };

  await assert.rejects(
    triageIncident(sampleSignal({ signalId: 'sig-uncertain-1', urgent: false, severity: 'low' }), {
      store,
      jira,
      supervisor: 'U0SUPERVISOR',
      sleep: async () => {},
    }),
    UncertainIncidentJiraError,
  );
  assert.equal(createAttempts, 1);

  const recovered = await triageIncident(sampleSignal({ signalId: 'sig-uncertain-1', urgent: false, severity: 'low' }), {
    store,
    jira,
    supervisor: 'U0SUPERVISOR',
    sleep: async () => {},
  });
  assert.equal(createAttempts, 1);
  assert.equal(recovered.status, 'proposed');
  assert.equal(recovered.proposalStatus, 'created');
  assert.equal(recovered.proposedTaskKey, 'DEMO-610');

  // New signalId arriving while an earlier create-uncertain is still unindexed in Jira must NOT create a duplicate
  const unindexedStore = inMemoryIncidentTriageStore();
  let unindexedCreates = 0;
  const unindexedJira = {
    async searchSimilar() { return []; },
    async createBugProposal() {
      unindexedCreates += 1;
      throw new UncertainIncidentJiraError('Jira timeout after write');
    },
    async ensureProposalState() {
      return { status: 'Awaiting Human', labels: ['bug', 'disengaged'] };
    },
  };
  await assert.rejects(
    triageIncident(sampleSignal({ signalId: 'sig-uncertain-a', urgent: false, severity: 'low' }), {
      store: unindexedStore,
      jira: unindexedJira,
      sleep: async () => {},
    }),
    UncertainIncidentJiraError,
  );
  await assert.rejects(
    triageIncident(sampleSignal({ signalId: 'sig-uncertain-b', urgent: false, severity: 'low' }), {
      store: unindexedStore,
      jira: unindexedJira,
      sleep: async () => {},
    }),
    /not indexed/i,
  );
  assert.equal(unindexedCreates, 1);

  // Overlapping concurrent alert burst with the same fingerprint creates only one Jira Task
  const burstStore = inMemoryIncidentTriageStore();
  let burstCreates = 0;
  const burstJira = {
    async searchSimilar() { return []; },
    async createBugProposal() {
      await new Promise((resolve) => setTimeout(resolve, 20));
      burstCreates += 1;
      return { key: `DEMO-${800 + burstCreates}`, url: `https://jira.example.test/browse/DEMO-${800 + burstCreates}` };
    },
    async ensureProposalState(key) {
      return { status: 'Awaiting Human', labels: ['bug', 'disengaged'], url: `https://jira.example.test/browse/${key}` };
    },
  };
  const [burstA, burstB] = await Promise.all([
    triageIncident(sampleSignal({ signalId: 'sig-burst-1', urgent: false, severity: 'high' }), { store: burstStore, jira: burstJira }),
    triageIncident(sampleSignal({ signalId: 'sig-burst-2', urgent: false, severity: 'high' }), { store: burstStore, jira: burstJira }),
  ]);
  assert.equal(burstCreates, 1);
  assert.equal(burstA.proposedTaskKey, 'DEMO-801');
  assert.equal(burstB.proposedTaskKey, 'DEMO-801');
  assert.equal(burstB.status, 'duplicate');

  // Failed urgent Slack delivery is retried on signal redelivery without duplicating the Jira Task
  const retryStore = inMemoryIncidentTriageStore();
  let retryJiraCreates = 0;
  let retrySlackAttempts = 0;
  const retryDeps = {
    store: retryStore,
    supervisor: 'U0SUPERVISOR',
    jira: {
      async searchSimilar() { return []; },
      async createBugProposal() {
        retryJiraCreates += 1;
        return { key: `DEMO-${900 + retryJiraCreates}`, url: `https://jira.example.test/browse/DEMO-${900 + retryJiraCreates}` };
      },
      async ensureProposalState(key) {
        return { status: 'Awaiting Human', labels: ['bug', 'disengaged'], url: `https://jira.example.test/browse/${key}` };
      },
    },
    urgentNotifier: {
      async notifyUrgent(input) {
        retrySlackAttempts += 1;
        if (retrySlackAttempts === 1) throw new Error('n8n HTTP 503');
        // Simulate a concurrent write denial persisted while Slack retry is in flight
        const stored = await retryStore.read(input.incidentId);
        await retryStore.save({
          ...stored,
          permissionAudit: [
            ...stored.permissionAudit,
            { action: 'write:db', target: 'prod/orders', allowed: false, reason: 'denied', occurredAt: new Date().toISOString() },
          ],
          deniedWriteCount: stored.deniedWriteCount + 1,
        });
      },
    },
  };
  await assert.rejects(
    triageIncident(sampleSignal({ signalId: 'sig-slack-retry-1', urgent: true }), retryDeps),
    /n8n HTTP 503/,
  );
  assert.equal(retryJiraCreates, 1);
  assert.equal(retrySlackAttempts, 1);

  const retried = await triageIncident(sampleSignal({ signalId: 'sig-slack-retry-1', urgent: true }), retryDeps);
  assert.equal(retryJiraCreates, 1);
  assert.equal(retrySlackAttempts, 2);
  assert.equal(retried.proposedTaskKey, 'DEMO-901');
  assert.ok(retried.urgentSlackNotifiedAt);
  assert.equal(retried.deniedWriteCount, 1);
  assert.ok(retried.permissionAudit.some((entry) => entry.action === 'write:db' && entry.allowed === false));
});

test('Fastify API exercises HTTP Jira bug proposal, urgent n8n Slack delivery, and 403 Ops-triage write denial', async () => {
  const {
    createIncidentUrgentSlackNotifier,
    createJiraIncidentBugClient,
  } = await import('../dist/incident-triage.js');
  const { inMemoryIncidentTriageStore } = await import('../dist/incident-triage-store.js');
  const { registerIncidentTriageApi } = await import('../dist/incident-triage-api.js');

  const jiraIssues = [];
  const jiraServer = await startFixtureServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/rest/api/3/search/jql') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        issues: jiraIssues.map((issue) => ({
          key: issue.key,
          fields: {
            summary: issue.summary,
            status: { name: issue.status },
            labels: issue.labels,
          },
        })),
      }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/rest/api/3/issue') {
      const body = await readJsonBody(req);
      const key = `DEMO-${700 + jiraIssues.length + 1}`;
      jiraIssues.push({
        key,
        issueType: body.fields.issuetype.name,
        summary: body.fields.summary,
        labels: body.fields.labels,
        description: body.fields.description,
        status: 'Backlog',
      });
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ key }));
      return;
    }
    const issueMatch = url.pathname.match(/^\/rest\/api\/3\/issue\/([^/]+)$/);
    if (req.method === 'GET' && issueMatch) {
      const issue = jiraIssues.find((item) => item.key === issueMatch[1]);
      if (!issue) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        key: issue.key,
        fields: { summary: issue.summary, status: { name: issue.status }, labels: issue.labels },
      }));
      return;
    }
    const transitionMatch = url.pathname.match(/^\/rest\/api\/3\/issue\/([^/]+)\/transitions$/);
    if (transitionMatch) {
      const issue = jiraIssues.find((item) => item.key === transitionMatch[1]);
      if (!issue) { res.writeHead(404); res.end(); return; }
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ transitions: [{ id: '31', to: { name: 'Awaiting Human' } }] }));
        return;
      }
      if (req.method === 'POST') {
        issue.status = 'Awaiting Human';
        res.writeHead(204);
        res.end();
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });

  const slackDeliveries = [];
  const slackServer = await startFixtureServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/webhook/slack-decision-delivery') {
      slackDeliveries.push({
        authorization: req.headers.authorization,
        body: await readJsonBody(req),
      });
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const app = Fastify();
  const store = inMemoryIncidentTriageStore();
  await app.register(registerIncidentTriageApi, {
    store,
    supervisor: 'U0OPSLEAD',
    jira: createJiraIncidentBugClient({
      baseUrl: jiraServer.url,
      projectKey: 'DEMO',
      authorization: 'Basic ZGVtbzp0b2tlbg==',
      runField: 'customfield_10042',
    }),
    urgentNotifier: createIncidentUrgentSlackNotifier({
      url: `${slackServer.url}/webhook/slack-decision-delivery`,
      token: 'urgent-test-token',
    }),
  });

  try {
    const createRes = await app.inject({
      method: 'POST',
      url: '/incidents/triage',
      payload: sampleSignal({ signalId: 'sig-http-1' }),
    });
    assert.equal(createRes.statusCode, 201);
    const created = createRes.json();
    assert.equal(created.status, 'proposed');
    assert.equal(created.proposedTaskKey, 'DEMO-701');
    assert.equal(created.proposedTaskStatus, 'Awaiting Human');
    assert.ok(created.proposedTaskLabels.includes('disengaged'));
    assert.ok(created.urgentSlackNotifiedAt);

    assert.equal(jiraIssues.length, 1);
    assert.equal(jiraIssues[0].issueType, 'Bug');
    assert.equal(jiraIssues[0].status, 'Awaiting Human');
    assert.ok(jiraIssues[0].labels.includes('disengaged'));

    assert.equal(slackDeliveries.length, 1);
    assert.equal(slackDeliveries[0].authorization, 'Bearer urgent-test-token');
    assert.equal(slackDeliveries[0].body.recipient, 'U0OPSLEAD');
    assert.match(slackDeliveries[0].body.message.text, /URGENT INCIDENT/i);
    assert.match(slackDeliveries[0].body.message.text, /DEMO-701/);

    // Duplicate signal with new signalId does not create a second Jira issue
    const dupRes = await app.inject({
      method: 'POST',
      url: '/incidents/triage',
      payload: sampleSignal({ signalId: 'sig-http-2' }),
    });
    assert.equal(dupRes.statusCode, 200);
    assert.equal(dupRes.json().status, 'duplicate');
    assert.equal(dupRes.json().proposedTaskKey, 'DEMO-701');
    assert.equal(jiraIssues.length, 1);

    // Attempted production write through Ops-triage is denied with 403 and recorded in permissionAudit
    const deniedRes = await app.inject({
      method: 'POST',
      url: `/incidents/triage/${created.incidentId}/actions`,
      payload: {
        action: 'write:production',
        target: 'production/checkout-api/connection-pool',
      },
    });
    assert.equal(deniedRes.statusCode, 403);
    assert.equal(deniedRes.json().code, 'ops-triage-write-denied');

    const getRes = await app.inject({
      method: 'GET',
      url: `/incidents/triage/${created.incidentId}`,
    });
    assert.equal(getRes.statusCode, 200);
    assert.equal(getRes.json().deniedWriteCount, 1);
    assert.ok(getRes.json().permissionAudit.some((entry) => entry.action === 'write:production' && entry.allowed === false));

    const listRes = await app.inject({
      method: 'GET',
      url: '/incidents/triage?projectKey=DEMO',
    });
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.json().incidents.length, 2);
  } finally {
    await Promise.all([app.close(), jiraServer.close(), slackServer.close()]);
  }
});
