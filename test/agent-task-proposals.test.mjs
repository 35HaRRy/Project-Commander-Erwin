import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';

function identity() {
  return {
    jiraKey: 'DEMO-100',
    run: 1,
    workflowId: 'lead/DEMO-100/1',
    executionId: '6f56b6d3-0000-4000-8000-000000000001',
  };
}

test('rejections, in-scope work and budget extensions stay in the original Run', async () => {
  const {
    inMemoryAgentTaskProposalStore,
    processAgentTaskProposals,
  } = await import('../dist/agent-task-proposals.js');
  const store = inMemoryAgentTaskProposalStore();
  const result = await processAgentTaskProposals(identity(), [
    { kind: 'rejection', title: 'Reviewer rejected the implementation', summary: 'Correct the same branch instead.' },
    { kind: 'in-scope-work', title: 'Add missing validation', summary: 'The current acceptance criteria already require it.' },
    { kind: 'budget-extension', title: 'Use a larger implementation budget', summary: 'Ask for more budget in the current Run.' },
  ], {
    store,
    jira: {
      async searchSimilar() { throw new Error('Jira must not be called'); },
      async createProposal() { throw new Error('Jira must not be called'); },
      async ensureProposalState() { throw new Error('Jira must not be called'); },
    },
    notifier: {
      async notify() { throw new Error('Slack must not be called'); },
    },
    supervisor: 'U123456',
  });

  assert.deepEqual(result.results.map(({ status, kind }) => [status, kind]), [
    ['kept-in-run', 'rejection'],
    ['kept-in-run', 'in-scope-work'],
    ['kept-in-run', 'budget-extension'],
  ]);
  assert.ok(result.results.every(({ createdTaskKey }) => createdTaskKey === null));
  assert.match(result.results[2].detail, /original Run/i);
  assert.equal((await store.list(identity())).length, 3);
});

test('agent-created Tasks become intake-eligible only after human activation', async () => {
  const { agentTaskIntakeEligible } = await import('../dist/agent-task-proposals.js');

  assert.equal(agentTaskIntakeEligible({ status: 'Awaiting Human', labels: ['disengaged'] }), false);
  assert.equal(agentTaskIntakeEligible({ status: 'Awaiting Human', labels: [] }), false);
  assert.equal(agentTaskIntakeEligible({ status: 'Ready', labels: ['disengaged'] }), false);
  assert.equal(agentTaskIntakeEligible({ status: 'Ready', labels: [] }), true);
});

test('eligible findings create an inactive Jira proposal and notify Slack for activation', async () => {
  const {
    inMemoryAgentTaskProposalStore,
    processAgentTaskProposals,
  } = await import('../dist/agent-task-proposals.js');
  const created = [];
  const ensured = [];
  const notifications = [];
  const result = await processAgentTaskProposals(identity(), [{
    kind: 'unrelated-finding',
    title: 'Fix flaky cache invalidation',
    summary: 'The implementer found an unrelated cache invalidation bug in the inventory module.',
    evidenceUrl: 'https://example.test/evidence/cache',
  }], {
    store: inMemoryAgentTaskProposalStore(),
    jira: {
      async searchSimilar() { return []; },
      async createProposal(input) {
        created.push(input);
        return { key: 'DEMO-200', url: 'https://jira.example.test/browse/DEMO-200' };
      },
      async ensureProposalState(key) {
        ensured.push(key);
        return { status: 'Awaiting Human', labels: ['disengaged'], url: 'https://jira.example.test/browse/DEMO-200' };
      },
    },
    notifier: {
      async notify(input) { notifications.push(input); },
    },
    supervisor: 'U123456',
    now: () => new Date('2026-12-16T01:20:00.000Z'),
  });

  assert.equal(created.length, 1);
  assert.ok(created[0].labels.includes('disengaged'));
  assert.ok(created[0].labels.some((label) => label.startsWith('pce-proposal-')));
  assert.deepEqual(ensured, ['DEMO-200']);
  assert.equal(result.results[0].status, 'created');
  assert.equal(result.results[0].createdTaskKey, 'DEMO-200');
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].taskKey, 'DEMO-200');
  assert.equal(notifications[0].supervisor, 'U123456');
  assert.match(result.results[0].detail, /Awaiting Human.*disengaged/i);
  assert.ok(result.results[0].slackNotifiedAt);
});

test('similar existing work is reused instead of creating a duplicate proposal', async () => {
  const {
    inMemoryAgentTaskProposalStore,
    processAgentTaskProposals,
  } = await import('../dist/agent-task-proposals.js');
  const searches = [];
  const notifications = [];
  const enforcement = [];
  let creates = 0;
  const result = await processAgentTaskProposals(identity(), [{
    kind: 'prerequisite',
    title: 'Fix flaky cache invalidation',
    summary: 'The missing cache invalidation prerequisite blocks safe implementation.',
  }], {
    store: inMemoryAgentTaskProposalStore(),
    jira: {
      async searchSimilar(input) {
        searches.push(input);
        return [{
          key: 'DEMO-199',
          title: 'fix flaky cache invalidation',
          status: 'Awaiting Human',
          labels: ['disengaged', 'pc-erwin-proposal', `pce-proposal-${input.fingerprint}`],
          url: 'https://jira.example.test/browse/DEMO-199',
        }];
      },
      async createProposal() {
        creates += 1;
        return { key: 'DEMO-200' };
      },
      async ensureProposalState(key, enforceInactive) {
        enforcement.push(enforceInactive);
        return { status: 'Awaiting Human', labels: ['disengaged'], url: 'https://jira.example.test/browse/DEMO-199' };
      },
    },
    notifier: {
      async notify(input) { notifications.push(input); },
    },
    supervisor: 'U123456',
  });

  assert.equal(searches.length, 1);
  assert.equal(creates, 0);
  assert.deepEqual(enforcement, [true]);
  assert.equal(result.results[0].status, 'existing');
  assert.equal(result.results[0].createdTaskKey, 'DEMO-199');
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].taskKey, 'DEMO-199');
});

test('retry after an uncertain Jira create response recovers the same Task without duplicating it', async () => {
  const {
    inMemoryAgentTaskProposalStore,
    processAgentTaskProposals,
    UncertainAgentTaskJiraError,
  } = await import('../dist/agent-task-proposals.js');
  const store = inMemoryAgentTaskProposalStore();
  const issues = new Map();
  const notifications = [];
  let createAttempts = 0;
  let laggedSearches = 0;
  const proposal = {
    kind: 'split',
    title: 'Split catalog migration into a separate Task',
    summary: 'The catalog migration exceeds the scope of the current implementation.',
  };
  const jira = {
    async searchSimilar({ fingerprint }) {
      if (issues.size && laggedSearches < 2) {
        laggedSearches += 1;
        return [];
      }
      return [...issues.values()].filter((issue) => issue.labels.includes(`pce-proposal-${fingerprint}`));
    },
    async createProposal(input) {
      createAttempts += 1;
      issues.set('DEMO-201', {
        key: 'DEMO-201',
        title: input.title,
        status: 'Awaiting Human',
        labels: input.labels,
        url: 'https://jira.example.test/browse/DEMO-201',
      });
      if (createAttempts === 1) throw new UncertainAgentTaskJiraError('Jira create response was not received');
      return { key: 'DEMO-201', url: 'https://jira.example.test/browse/DEMO-201' };
    },
    async ensureProposalState(key) {
      const issue = issues.get(key);
      return { status: issue.status, labels: issue.labels, url: issue.url };
    },
  };
  const dependencies = {
    store,
    jira,
    notifier: { async notify(input) { notifications.push(input); } },
    supervisor: 'U123456',
    sleep: async () => {},
  };

  await assert.rejects(
    processAgentTaskProposals(identity(), [proposal], dependencies),
    /response was not received/i,
  );
  assert.equal(createAttempts, 1);
  assert.equal((await store.list(identity()))[0].status, 'create-uncertain');

  const recovered = await processAgentTaskProposals(identity(), [proposal], dependencies);
  assert.equal(createAttempts, 1);
  assert.equal(issues.size, 1);
  assert.equal(recovered.results[0].status, 'created');
  assert.equal(recovered.results[0].createdTaskKey, 'DEMO-201');
  assert.equal(notifications.length, 1);
});

test('the Jira adapter creates then reconciles an inactive Task through the real HTTP boundary', async (t) => {
  const {
    createJiraAgentTaskClient,
    inMemoryAgentTaskProposalStore,
    processAgentTaskProposals,
  } = await import('../dist/agent-task-proposals.js');
  const issues = new Map();
  const requests = [];
  const server = createServer(async (req, res) => {
    const body = await new Promise((resolve) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => resolve(raw ? JSON.parse(raw) : null));
    });
    requests.push({ method: req.method, url: req.url, body });
    res.setHeader('content-type', 'application/json');
    const url = new URL(req.url, 'http://jira.test');
    if (req.method === 'GET' && url.pathname === '/rest/api/3/search/jql') {
      const jql = url.searchParams.get('jql') ?? '';
      const label = /labels\s*=\s*([a-zA-Z0-9-]+)/.exec(jql)?.[1];
      const found = [...issues.values()].filter((issue) => label && issue.fields.labels.includes(label));
      res.end(JSON.stringify({ issues: found }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/rest/api/3/issue') {
      const key = `DEMO-${200 + issues.size}`;
      const issue = { key, fields: { ...body.fields, status: { name: 'Ready' } } };
      issues.set(key, issue);
      res.writeHead(201).end(JSON.stringify({ key }));
      return;
    }
    const issueMatch = /^\/rest\/api\/3\/issue\/(DEMO-\d+)(\/transitions)?$/.exec(url.pathname);
    if (issueMatch) {
      const issue = issues.get(issueMatch[1]);
      if (req.method === 'GET' && !issueMatch[2]) {
        res.end(JSON.stringify(issue));
        return;
      }
      if (req.method === 'GET' && issueMatch[2]) {
        res.end(JSON.stringify({ transitions: [{ id: '41', to: { name: 'Awaiting Human' } }] }));
        return;
      }
      if (req.method === 'POST' && issueMatch[2]) {
        issue.fields.status = { name: 'Awaiting Human' };
        res.end(JSON.stringify({}));
        return;
      }
    }
    res.writeHead(404).end(JSON.stringify({ error: 'missing fixture route' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const notifications = [];
  const result = await processAgentTaskProposals(identity(), [{
    kind: 'review-follow-up',
    title: 'Clean up cache key naming',
    summary: 'Non-blocking reviewer follow-up: cache key names should describe their tenant scope.',
    evidenceUrl: 'https://example.test/review#finding-1',
  }], {
    store: inMemoryAgentTaskProposalStore(),
    jira: createJiraAgentTaskClient({
      baseUrl: `http://127.0.0.1:${port}`,
      projectKey: 'DEMO',
      authorization: 'Basic fixture',
      runField: 'customfield_10001',
    }),
    notifier: { async notify(input) { notifications.push(input); } },
    supervisor: 'U123456',
  });

  assert.equal(result.results[0].status, 'created');
  assert.equal(result.results[0].createdTaskKey, 'DEMO-200');
  const issue = issues.get('DEMO-200');
  assert.equal(issue.fields.status.name, 'Awaiting Human');
  assert.ok(issue.fields.labels.includes('disengaged'));
  assert.equal(issue.fields.issuetype.name, 'Task');
  assert.equal(issue.fields.customfield_10001, 1);
  const createRequest = requests.find(({ method, url }) => method === 'POST' && url === '/rest/api/3/issue');
  assert.match(createRequest.body.fields.description.content[0].content[0].text, /pc-erwin-proposal-fingerprint/);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].taskUrl, /browse\/DEMO-200/);
});

test('a failed existing proposal is terminal and is not transitioned back', async (t) => {
  const { createJiraAgentTaskClient } = await import('../dist/agent-task-proposals.js');
  let transitionReads = 0;
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    const url = new URL(req.url, 'http://jira.test');
    if (req.method === 'GET' && url.pathname === '/rest/api/3/issue/DEMO-9') {
      res.end(JSON.stringify({ key: 'DEMO-9', fields: { status: { name: 'Failed' }, labels: ['disengaged'] } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/rest/api/3/issue/DEMO-9/transitions') {
      transitionReads += 1;
      res.writeHead(500).end(JSON.stringify({ error: 'must not read transitions' }));
      return;
    }
    res.writeHead(404).end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const client = createJiraAgentTaskClient({
    baseUrl: `http://127.0.0.1:${port}`,
    projectKey: 'DEMO',
    authorization: 'Basic fixture',
    runField: 'customfield_10001',
  });

  assert.deepEqual(await client.ensureProposalState('DEMO-9'), {
    status: 'Failed',
    labels: ['disengaged'],
    url: `http://127.0.0.1:${port}/browse/DEMO-9`,
  });
  assert.equal(transitionReads, 0);
});

test('a rate-limited Jira create stays retryable instead of becoming uncertain', async () => {
  const { createJiraAgentTaskClient, UncertainAgentTaskJiraError } = await import('../dist/agent-task-proposals.js');
  const client = createJiraAgentTaskClient({
    baseUrl: 'https://jira.example.test',
    projectKey: 'DEMO',
    authorization: 'Basic fixture',
    runField: 'customfield_10001',
    send: async () => new Response('rate limited', { status: 429 }),
  });

  await assert.rejects(
    client.createProposal({
      fingerprint: 'a'.repeat(64),
      title: 'Split catalog migration',
      summary: 'The catalog migration exceeds the current scope.',
      labels: ['disengaged'],
    }),
    (error) => {
      assert.equal(error instanceof UncertainAgentTaskJiraError, false);
      assert.match(error.message, /HTTP 429/);
      return true;
    },
  );
});

test('non-blocking independent review findings become review follow-up proposals only', async () => {
  const { reviewFollowUpProposals } = await import('../dist/agent-task-proposals.js');
  const review = {
    target: { url: 'https://github.com/example/project/pull/12' },
    rounds: [{
      round: 1,
      review: {
        findings: [
          { severity: 'major', location: { path: 'src/a.ts', line: 2 }, detail: 'Blocking defect' },
          { severity: 'minor', location: { path: 'src/b.ts', line: 8 }, detail: 'Rename cache key for tenant scope' },
          { severity: 'note', location: { path: 'src/c.ts' }, detail: 'Document cache ownership' },
        ],
      },
    }],
  };

  assert.deepEqual(reviewFollowUpProposals(review), [
    {
      kind: 'review-follow-up',
      title: 'Rename cache key for tenant scope',
      summary: 'Independent review round 1 non-blocking finding at src/b.ts:8: Rename cache key for tenant scope',
      evidenceUrl: 'https://github.com/example/project/pull/12',
    },
    {
      kind: 'review-follow-up',
      title: 'Document cache ownership',
      summary: 'Independent review round 1 non-blocking finding at src/c.ts: Document cache ownership',
      evidenceUrl: 'https://github.com/example/project/pull/12',
    },
  ]);
});

test('the Slack notifier asks the supervisor to activate the inactive proposal', async (t) => {
  const { createAgentTaskProposalNotifier } = await import('../dist/agent-task-proposals.js');
  const deliveries = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      deliveries.push({ authorization: req.headers.authorization, body: JSON.parse(raw) });
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const notifier = createAgentTaskProposalNotifier({
    url: `http://127.0.0.1:${server.address().port}`,
    token: 'fixture-token',
  });

  await notifier.notify({
    run: identity(),
    proposal: {
      kind: 'unrelated-finding',
      title: 'Fix cache invalidation',
      summary: 'Unrelated defect found during implementation.',
    },
    taskKey: 'DEMO-202',
    taskUrl: 'https://jira.example.test/browse/DEMO-202',
    supervisor: 'U123456',
  });

  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].authorization, 'Bearer fixture-token');
  assert.equal(deliveries[0].body.recipient, 'U123456');
  assert.match(deliveries[0].body.message.text, /DEMO-202.*Awaiting Human.*disengaged.*Ready/s);
  assert.match(deliveries[0].body.message.text, /remove the disengaged label/i);
});

test('every eligible finding kind can become an inactive proposal Task', async () => {
  const {
    creatableAgentTaskKinds,
    inMemoryAgentTaskProposalStore,
    processAgentTaskProposals,
  } = await import('../dist/agent-task-proposals.js');
  const createdTitles = [];
  const result = await processAgentTaskProposals(identity(), creatableAgentTaskKinds.map((kind, index) => ({
    kind,
    title: `${kind} proposal ${index}`,
    summary: `A ${kind} finding outside the current Run scope.`,
  })), {
    store: inMemoryAgentTaskProposalStore(),
    jira: {
      async searchSimilar() { return []; },
      async createProposal(input) {
        createdTitles.push(input.title);
        return { key: `DEMO-${300 + createdTitles.length}` };
      },
      async ensureProposalState(key) {
        return { status: 'Awaiting Human', labels: ['disengaged'], url: `https://jira.example.test/browse/${key}` };
      },
    },
    notifier: { async notify() {} },
    supervisor: 'U123456',
  });

  assert.deepEqual(creatableAgentTaskKinds, ['unrelated-finding', 'split', 'prerequisite', 'review-follow-up']);
  assert.deepEqual(result.results.map(({ status }) => status), creatableAgentTaskKinds.map(() => 'created'));
  assert.equal(createdTitles.length, creatableAgentTaskKinds.length);
});

test('a title-similar human Task is not converted into an inactive agent proposal', async () => {
  const {
    inMemoryAgentTaskProposalStore,
    processAgentTaskProposals,
  } = await import('../dist/agent-task-proposals.js');
  const notifications = [];
  const store = inMemoryAgentTaskProposalStore();
  let creates = 0;
  let stateChecks = 0;
  const result = await processAgentTaskProposals(identity(), [{
    kind: 'unrelated-finding',
    title: 'Fix cache invalidation',
    summary: 'The implementer found an unrelated cache invalidation defect.',
  }], {
    store,
    jira: {
      async searchSimilar() {
        return [{
          key: 'DEMO-150',
          title: 'Fix cache invalidation defect',
          status: 'In Progress',
          labels: [],
          url: 'https://jira.example.test/browse/DEMO-150',
        }];
      },
      async createProposal() {
        creates += 1;
        return { key: 'DEMO-151' };
      },
      async ensureProposalState() {
        stateChecks += 1;
        return { status: 'Awaiting Human', labels: ['disengaged'] };
      },
    },
    notifier: { async notify(input) { notifications.push(input); } },
    supervisor: 'U123456',
  });

  assert.equal(creates, 0);
  assert.equal(stateChecks, 0);
  assert.equal(notifications.length, 0);
  assert.equal(result.results[0].status, 'existing');
  assert.equal(result.results[0].createdTaskKey, 'DEMO-150');
  assert.match(result.results[0].detail, /already covers the finding/i);

  const retried = await processAgentTaskProposals(identity(), [{
    kind: 'unrelated-finding',
    title: 'Fix cache invalidation',
    summary: 'The implementer found an unrelated cache invalidation defect.',
  }], {
    store,
    jira: {
      async searchSimilar() { throw new Error('stored human-task dedupe must not search again'); },
      async createProposal() { throw new Error('stored human-task dedupe must not create'); },
      async ensureProposalState() {
        stateChecks += 1;
        throw new Error('stored human-task dedupe must not be converted');
      },
    },
    notifier: { async notify(input) { notifications.push(input); } },
    supervisor: 'U123456',
  });
  assert.equal(retried.results[0].createdTaskKey, 'DEMO-150');
  assert.equal(stateChecks, 0);
  assert.equal(notifications.length, 0);
});

test('the post-merge activity stores durable proposal evidence through the workflow seam', async (t) => {
  const { createActivities } = await import('../dist/activities.js');
  const issues = new Map();
  const slackDeliveries = [];
  const leadEvents = [];
  const proposalRows = new Map();
  const query = async (text, values = []) => {
    if (text.includes('INSERT INTO lead_events')) {
      leadEvents.push(values);
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('FROM agent_task_proposals WHERE jira_key = $1 AND run = $2 AND fingerprint = $3')) {
      const row = proposalRows.get(`${values[0]}/${values[1]}/${values[2]}`);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (text.includes('INSERT INTO agent_task_proposals')) {
      const key = `${values[0]}/${values[1]}/${values[2]}`;
      const prior = proposalRows.get(key);
      const now = new Date('2026-12-16T02:00:00.000Z');
      const row = {
        workflow_id: values[3], execution_id: values[4], fingerprint: values[2], kind: values[5],
        title: values[6], summary: values[7], status: values[8], created_task_key: values[9],
        detail: values[10], slack_notified_at: values[11], created_at: prior?.created_at ?? now, updated_at: now,
      };
      proposalRows.set(key, row);
      return { rows: [row], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  const jiraServer = createServer(async (req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      const url = new URL(req.url, 'http://jira.test');
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && url.pathname === '/rest/api/3/search/jql') {
        res.end(JSON.stringify({ issues: [] }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/rest/api/3/issue') {
        issues.set('DEMO-400', { key: 'DEMO-400', fields: { ...body.fields, status: { name: 'To Do' } } });
        res.writeHead(201).end(JSON.stringify({ key: 'DEMO-400' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/rest/api/3/issue/DEMO-400') {
        res.end(JSON.stringify(issues.get('DEMO-400')));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/rest/api/3/issue/DEMO-400/transitions') {
        res.end(JSON.stringify({ transitions: [{ id: '41', to: { name: 'Awaiting Human' } }] }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/rest/api/3/issue/DEMO-400/transitions') {
        issues.get('DEMO-400').fields.status = { name: 'Awaiting Human' };
        res.writeHead(204).end();
        return;
      }
      res.writeHead(404).end('{}');
    });
  });
  const slackServer = createServer(async (req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      slackDeliveries.push(JSON.parse(raw));
      res.end('{}');
    });
  });
  await Promise.all([
    new Promise((resolve) => jiraServer.listen(0, '127.0.0.1', resolve)),
    new Promise((resolve) => slackServer.listen(0, '127.0.0.1', resolve)),
  ]);
  t.after(() => { jiraServer.close(); slackServer.close(); });
  const activities = createActivities({ query }, undefined, {}, {}, {}, {
    jira: {
      baseUrl: `http://127.0.0.1:${jiraServer.address().port}`,
      projectKey: 'DEMO',
      authorization: 'Basic fixture',
      runField: 'customfield_10001',
    },
    slack: {
      url: `http://127.0.0.1:${slackServer.address().port}`,
      token: 'fixture-token',
    },
  });

  await activities.processAgentTaskProposals(identity(), [{
    kind: 'unrelated-finding',
    title: 'Fix orphaned cache entries',
    summary: 'Implementation found orphaned cache entries outside the current acceptance criteria.',
  }], 'U123456');

  assert.equal(slackDeliveries.length, 1);
  assert.equal([...proposalRows.values()].length, 1);
  assert.equal([...proposalRows.values()][0].created_task_key, 'DEMO-400');
  assert.equal(issues.get('DEMO-400').fields.status.name, 'Awaiting Human');
});

test('implementer responses parse only eligible structured out-of-scope findings', async () => {
  const { parseImplementerAgentTaskProposals } = await import('../dist/implementation.js');
  const parsed = parseImplementerAgentTaskProposals(`Implemented the scoped fix.
PC_ERWIN_AGENT_TASK_PROPOSALS:
[
  {"kind":"unrelated-finding","title":"Fix cache invalidation","summary":"Unrelated cache defect found while implementing."},
  {"kind":"split","title":"Split catalog migration","summary":"Catalog migration exceeds this task scope.","evidenceUrl":"https://example.test/evidence"},
  {"kind":"prerequisite","title":"Provide inventory schema","summary":"The inventory schema migration must land first."},
  {"kind":"budget-extension","title":"Need more budget","summary":"This must stay in the same Run."},
  {"kind":"unrelated-finding","title":"","summary":"invalid"}
]
Done.`);

  assert.deepEqual(parsed.map(({ kind, title }) => [kind, title]), [
    ['unrelated-finding', 'Fix cache invalidation'],
    ['split', 'Split catalog migration'],
    ['prerequisite', 'Provide inventory schema'],
  ]);
  assert.deepEqual(parseImplementerAgentTaskProposals('No marker in this response'), []);
});

test('an already activated existing proposal is reused without disengaging it again', async () => {
  const {
    inMemoryAgentTaskProposalStore,
    processAgentTaskProposals,
  } = await import('../dist/agent-task-proposals.js');
  const notifications = [];
  const issue = {
    key: 'DEMO-170',
    title: 'Fix cache invalidation',
    status: 'In Progress',
    labels: ['pc-erwin-proposal'],
    url: 'https://jira.example.test/browse/DEMO-170',
  };
  const store = inMemoryAgentTaskProposalStore();
  const proposal = {
    kind: 'unrelated-finding',
    title: 'Fix cache invalidation',
    summary: 'The implementer found an unrelated cache invalidation defect.',
  };
  const dependencies = {
    store,
    jira: {
      async searchSimilar({ fingerprint }) {
        return [{ ...issue, labels: [...issue.labels, `pce-proposal-${fingerprint}`] }];
      },
      async createProposal() { throw new Error('must not create'); },
      async ensureProposalState(key, enforceInactive) {
        assert.equal(enforceInactive, true);
        return { status: issue.status, labels: issue.labels, url: issue.url };
      },
    },
    notifier: { async notify(input) { notifications.push(input); } },
    supervisor: 'U123456',
  };

  const result = await processAgentTaskProposals(identity(), [proposal], dependencies);
  assert.equal(result.results[0].status, 'existing');
  assert.equal(result.results[0].createdTaskKey, 'DEMO-170');
  assert.match(result.results[0].detail, /already activated/i);
  assert.equal(notifications.length, 0);
});

test('the implementer prompt advertises proposals only when external creation is enabled', async () => {
  const { createImplementerPrompts } = await import('../dist/implementation.js');
  const input = {
    run: { jiraKey: 'DEMO-1', run: 1, workflowId: 'lead/DEMO-1/1', executionId: crypto.randomUUID() },
    task: { title: 'Implement feature', description: 'Scoped implementation', acceptanceCriteria: ['It works'] },
    plan: {
      planSha256: 'a'.repeat(64),
      plan: {
        specification: '# Plan\n\n## Goal\n\nImplement.\n\n## Scope\n\nSmall.\n\n## Verification\n\nTest.',
        acceptanceCriteria: ['It works'],
        intendedFiles: ['src/feature.js'],
      },
      appliedStandards: { requiredSpecificationSections: [], plannerInstructions: [] },
    },
  };
  assert.equal(createImplementerPrompts(input).red.includes('PC_ERWIN_AGENT_TASK_PROPOSALS:'), false);
  assert.equal(createImplementerPrompts({ ...input, agentTaskProposalsEnabled: true }).red.includes('PC_ERWIN_AGENT_TASK_PROPOSALS:'), true);
});

test('disabled proposal creation ignores creatable output while kept-in-run evidence remains local', async () => {
  const { createActivities } = await import('../dist/activities.js');
  const writes = [];
  const activities = createActivities({
    async query(text, values = []) {
      if (text.includes('INSERT INTO agent_task_proposals')) writes.push(values);
      return { rows: [{ workflow_id: 'w', execution_id: crypto.randomUUID(), fingerprint: values[2], kind: values[5], title: values[6], summary: values[7], status: values[8], created_task_key: values[9], detail: values[10], slack_notified_at: values[11], created_at: new Date(), updated_at: new Date() }], rowCount: 1 };
    },
  }, undefined, {}, {}, {}, {});

  const result = await activities.processAgentTaskProposals(identity(), [
    { kind: 'unrelated-finding', title: 'Fix cache invalidation', summary: 'Out of scope.' },
    { kind: 'rejection', title: 'Reviewer rejected implementation', summary: 'Correct this Run.' },
  ], 'U123456');

  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].kind, 'rejection');
  assert.equal(writes.length, 1);
});

test('confirmed build diagnostics are redacted, source-scoped and ordinary failures are not identified', async () => {
  const { reportedBuildPrerequisite, confirmedBuildPrerequisiteProposal } = await import('../dist/build-prerequisite.js');
  const marker = { code: 'build-prerequisite', detail: 'Missing synthetic-sensitive token fixture', action: 'do not transmit synthetic-sensitive' };
  const report = {
    status: 'failed', failure: { step: 'build', exitCode: 1 },
    workspace: { head: 'a'.repeat(40) }, run: identity(),
    steps: [{ phase: 'build', status: 'failed', exitCode: 1, timedOut: false }],
    prerequisites: [marker],
    evidence: { sha256: 'a'.repeat(64), summary: { testsFailed: null, testsPassed: null } },
  };
  const fingerprint = reportedBuildPrerequisite(report);
  assert.match(fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(reportedBuildPrerequisite({ ...report, prerequisites: [{ ...marker, detail: '  MISSING  synthetic-sensitive token fixture  ' }] }), fingerprint);
  assert.notEqual(reportedBuildPrerequisite({ ...report, run: { ...identity(), jiraKey: 'DEMO-101' } }), fingerprint);
  assert.equal(reportedBuildPrerequisite({ ...report, status: 'blocked' }), undefined);
  assert.equal(reportedBuildPrerequisite({ ...report, steps: [{ ...report.steps[0], timedOut: true }] }), undefined);
  assert.equal(reportedBuildPrerequisite({ ...report, prerequisites: [{ ...marker, code: 'build-failed' }] }), undefined);
  assert.equal(reportedBuildPrerequisite({ ...report, evidence: { ...report.evidence, summary: { testsFailed: 1 } } }), undefined);
  const proposal = confirmedBuildPrerequisiteProposal(identity(), fingerprint);
  assert.equal(proposal.kind, 'prerequisite');
  assert.match(proposal.title, /DEMO-100/);
  assert.doesNotMatch(JSON.stringify(proposal), /synthetic-sensitive|token fixture/);
});

test('confirmed build proposal reserves before creation and reconciles repeated Runs with one outbox reservation', async () => {
  const { processConfirmedBuildPrerequisite } = await import('../dist/build-prerequisite-proposals.js');
  const { inMemoryAgentTaskProposalStore, UncertainAgentTaskJiraError } = await import('../dist/agent-task-proposals.js');
  const store = inMemoryAgentTaskProposalStore();
  const sourceStore = {
    ...store,
    read: async (run, fingerprint) => await store.read(run, fingerprint) ?? await store.read(identity(), fingerprint),
  };
  const jiraTasks = [];
  const outbox = new Set();
  let creates = 0;
  const deps = {
    projectKey: 'DEMO', store: sourceStore,
    jira: {
      async searchSimilar() { return jiraTasks; },
      async createProposal(input) {
        creates++;
        const pending = (await store.list(identity()))[0];
        assert.equal(pending.status, 'create-uncertain');
        assert.ok(input.labels.includes('disengaged'));
        jiraTasks.push({ key: 'DEMO-200', title: input.title, labels: input.labels, status: 'Awaiting Human' });
        throw new UncertainAgentTaskJiraError('synthetic lost acknowledgement');
      },
      async ensureProposalState(key) { assert.equal(key, 'DEMO-200'); return { status: 'Awaiting Human', labels: ['disengaged'] }; },
    },
    notifier: { async notify({ taskKey }) { outbox.add(taskKey); } },
  };
  const fingerprint = 'b'.repeat(64);
  await assert.rejects(() => processConfirmedBuildPrerequisite(identity(), fingerprint, 'U123', deps), /lost acknowledgement/);
  const second = await processConfirmedBuildPrerequisite({ ...identity(), run: 2 }, fingerprint, 'U123', deps);
  const third = await processConfirmedBuildPrerequisite({ ...identity(), run: 2 }, fingerprint, 'U123', deps);
  assert.equal(creates, 1);
  assert.equal(second.results[0].createdTaskKey, 'DEMO-200');
  assert.equal(third.results[0].slackNotifiedAt, null);
  assert.match(third.results[0].detail, /notification queued/);
  assert.deepEqual([...outbox], ['DEMO-200']);
  await assert.rejects(() => processConfirmedBuildPrerequisite(identity(), fingerprint, 'U123', { ...deps, projectKey: 'OTHER' }), /Project tracker/);
});

test('confirmed Jira create releases only definitive HTTP rejections for a later Run', async () => {
  const { processConfirmedBuildPrerequisite } = await import('../dist/build-prerequisite-proposals.js');
  const { inMemoryAgentTaskProposalStore, createJiraAgentTaskClient } = await import('../dist/agent-task-proposals.js');
  for (const rejectedStatus of [400, 401, 403, 429]) {
    const store = inMemoryAgentTaskProposalStore();
    const sourceStore = {
      ...store,
      read: async (run, fingerprint) => await store.read(run, fingerprint) ?? await store.read(identity(), fingerprint),
    };
    let creates = 0;
    const jira = createJiraAgentTaskClient({
      baseUrl: 'https://jira.example.test', projectKey: 'DEMO', authorization: 'synthetic', runField: 'customfield_123',
      async send(url, init) {
        const path = new URL(url).pathname;
        if (path.endsWith('/search/jql')) return Response.json({ issues: [] });
        if (path.endsWith('/issue') && init.method === 'POST') {
          creates++;
          if (creates === 1) return new Response('', { status: rejectedStatus });
          return Response.json({ key: 'DEMO-200' }, { status: 201 });
        }
        if (path.endsWith('/DEMO-200')) return Response.json({ fields: { status: { name: 'Awaiting Human' }, labels: ['disengaged'] } });
        throw new Error('Unexpected fixture request');
      },
    });
    const notified = new Set();
    const deps = { projectKey: 'DEMO', store: sourceStore, jira, notifier: { async notify({ taskKey }) { notified.add(taskKey); } } };
    await assert.rejects(() => processConfirmedBuildPrerequisite(identity(), 'c'.repeat(64), 'U123', deps), /HTTP/);
    assert.equal((await store.list(identity()))[0].status, 'create-rejected');
    const recovered = await processConfirmedBuildPrerequisite({ ...identity(), run: 2 }, 'c'.repeat(64), 'U123', deps);
    assert.equal(recovered.results[0].createdTaskKey, 'DEMO-200');
    assert.equal(creates, 2);
    assert.deepEqual([...notified], ['DEMO-200']);
  }
});

test('cancellation after preclaim but before Jira dispatch releases the reservation without creating a Task', async () => {
  const { processConfirmedBuildPrerequisite, cancellationAwarePrerequisiteJira } = await import('../dist/build-prerequisite-proposals.js');
  const { inMemoryAgentTaskProposalStore, UncertainAgentTaskJiraError } = await import('../dist/agent-task-proposals.js');
  const store = inMemoryAgentTaskProposalStore();
  const cancel = new AbortController();
  let creates = 0;
  const notifications = new Set();
  const sourceStore = {
    ...store,
    read: async (run, fingerprint) => await store.read(run, fingerprint) ?? await store.read(identity(), fingerprint),
    async save(record) {
      const saved = await store.save(record);
      if (record.status === 'create-uncertain' && record.run === 1) cancel.abort();
      return saved;
    },
  };
  const jira = {
    async searchSimilar() { return []; },
    async createProposal() { creates++; return { key: 'DEMO-200' }; },
    async ensureProposalState() { return { status: 'Awaiting Human', labels: ['disengaged'] }; },
  };
  const deps = { projectKey: 'DEMO', store: sourceStore, notifier: { async notify({ taskKey }) { notifications.add(taskKey); } } };
  const fp = 'd'.repeat(64);
  await assert.rejects(() => processConfirmedBuildPrerequisite(identity(), fp, 'U123', {
    ...deps, jira: cancellationAwarePrerequisiteJira(jira, cancel.signal),
  }), /abort|cancel/i);
  assert.equal(creates, 0, 'the underlying create transport was never invoked');
  assert.equal(notifications.size, 0);
  assert.equal((await store.list(identity()))[0].status, 'create-rejected');
  const recovered = await processConfirmedBuildPrerequisite({ ...identity(), run: 2 }, fp, 'U123', {
    ...deps, jira: cancellationAwarePrerequisiteJira(jira),
  });
  assert.equal(recovered.results[0].createdTaskKey, 'DEMO-200');
  assert.equal(creates, 1);
  assert.equal(notifications.size, 1);

  // Once the underlying client was invoked, a cancellation or lost response
  // cannot prove that a remote write did not happen.
  const inFlight = new AbortController();
  const later = { ...identity(), run: 3 };
  await assert.rejects(() => processConfirmedBuildPrerequisite(later, 'e'.repeat(64), 'U123', {
    ...deps, jira: cancellationAwarePrerequisiteJira({
      ...jira, async createProposal() {
        creates++;
        inFlight.abort();
        throw new UncertainAgentTaskJiraError('synthetic response lost after dispatch');
      },
    }, inFlight.signal),
  }), /response lost/);
  assert.equal((await store.list(later))[0].status, 'create-uncertain');
  assert.equal(creates, 2);
});
