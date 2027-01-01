import { fixtureWebhookDeliveryStore } from '../dist/webhook-delivery.js';
import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import Fastify from 'fastify';

const secret = 'synthetic-webhook-secret';
const event = { webhookEvent: 'jira:issue_updated', issue: { key: 'PILOT-1', fields: { customfield_10001: 1 } } };
const raw = JSON.stringify(event, null, 2);
const signature = (payload) => 'sha256=' + createHmac('sha256', secret).update(payload).digest('hex');

test('the private webhook verifies raw Jira bytes before routing a Run to Temporal', async (t) => {
  const { registerJiraWebhook } = await import('../dist/jira-webhook.js');
  const app = Fastify();
  t.after(() => app.close());
  const routes = [];
  const statuses = [];
  await app.register(registerJiraWebhook, { deliveryStore: fixtureWebhookDeliveryStore(),
    secret,
    runField: 'customfield_10001',
    async routeRun(run) { routes.push(run); },
    async recordStatus(jiraKey, status, occurredAt) { statuses.push([jiraKey, status, occurredAt?.toISOString()]); },
  });
  const send = (payload, signed) => app.inject({
    method: 'POST', url: '/webhooks/jira', payload,
    headers: { 'content-type': 'application/json', ...(signed && { 'x-hub-signature': signed }) },
  });
  assert.equal((await send(raw)).statusCode, 401);
  assert.equal((await send(raw + '\n', signature(raw))).statusCode, 401);
  assert.equal((await send('{', signature('{'))).statusCode, 400);
  assert.equal((await send(raw, signature(raw))).statusCode, 202);
  const ignored = JSON.stringify({ ...event, webhookEvent: 'jira:issue_deleted' });
  assert.equal((await send(ignored, signature(ignored))).statusCode, 204);
  const invalid = raw.replace(': 1', ': "1"');
  assert.equal((await send(invalid, signature(invalid))).statusCode, 204);
  const doneWithoutRun = JSON.stringify({
    webhookEvent: 'jira:issue_updated',
    timestamp: 1766000000000,
    issue: { key: 'PILOT-2', fields: { status: { name: 'Done', statusCategory: { key: 'done' } } } },
  });
  assert.equal((await send(doneWithoutRun, signature(doneWithoutRun))).statusCode, 204);
  assert.deepEqual(routes, [{ jiraKey: 'PILOT-1', run: 1 }]);
  assert.deepEqual(statuses, [['PILOT-2', 'done', new Date(1766000000000).toISOString()]]);
});

test('the Jira webhook acknowledges only after the Run is durably routed and accepts a redelivery after a failure', async (t) => {
  const { registerJiraWebhook } = await import('../dist/jira-webhook.js');
  const app = Fastify();
  t.after(() => app.close());
  const routed = Promise.withResolvers();
  let attempts = 0;
  await app.register(registerJiraWebhook, { deliveryStore: fixtureWebhookDeliveryStore(),
    secret,
    runField: 'customfield_10001',
    async routeRun() {
      attempts += 1;
      if (attempts === 1) throw new Error('terminating connection due to administrator command');
      await routed.promise;
    },
  });
  const send = () => app.inject({
    method: 'POST', url: '/webhooks/jira', payload: raw,
    headers: { 'content-type': 'application/json', 'x-hub-signature': signature(raw) },
  });
  assert.equal((await send()).statusCode, 500);
  let acknowledged = false;
  const redelivery = send().then((response) => { acknowledged = true; return response; });
  while (attempts < 2) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(acknowledged, false);
  routed.resolve();
  assert.equal((await redelivery).statusCode, 202);
});

test('the importable n8n workflow routes only the named POST webhook and forwards unmodified bytes', async () => {
  const workflow = JSON.parse(await readFile(new URL('../n8n/jira-intake.json', import.meta.url)));
  const [webhook, forward, respond] = workflow.nodes;
  assert.equal(webhook.parameters.httpMethod, 'POST');
  assert.equal(webhook.parameters.path, 'jira-intake');
  assert.equal(webhook.parameters.options.rawBody, true);
  assert.equal(forward.parameters.url, 'http://api:3000/webhooks/jira');
  assert.equal(forward.parameters.contentType, 'binaryData');
  assert.equal(forward.parameters.inputDataFieldName, 'data');
  assert.match(JSON.stringify(forward.parameters.headerParameters), /x-hub-signature/);
  assert.match(respond.parameters.options.responseCode, /statusCode/);
});

const identity = { jiraKey: 'PILOT-1', run: 1, workflowId: 'jira-lead/PILOT-1/1', executionId: 'execution-1' };
const jiraBase = 'https://pilot.atlassian.net';

async function jiraFixture(publicOrigin) {
  const { createJiraActivities } = await import('../dist/jira-activities.js');
  const state = {
    record: { version: 1, readiness: { canAcceptWork: true }, project: { jira: { baseUrl: jiraBase, projectKey: 'PILOT' } } },
    issue: { key: identity.jiraKey, fields: {
      project: { key: 'PILOT' }, status: { name: 'Ready' }, labels: [], customfield_10001: 1,
    } },
    claims: new Map(), reservations: new Set(), links: new Map(), comments: [], requests: [],
    loseTransition: false, loseComment: false, refuseComment: false, rateLimitComment: false, hideComments: false,
  };
  const config = {
    runField: 'customfield_10001', stepField: 'customfield_10002',
    temporalUi: 'http://127.0.0.1:8233', authorization: 'Basic synthetic', publicOrigin,
  };
  const store = {
    async claim(run) {
      const claimed = state.claims.get(run.workflowId);
      if (claimed) return claimed === run.executionId;
      state.claims.set(run.workflowId, run.executionId);
      return true;
    },
    async reserveComment(run) {
      if (state.reservations.has(run.workflowId)) return false;
      state.reservations.add(run.workflowId);
      return true;
    },
    async releaseComment(run) { state.reservations.delete(run.workflowId); },
  };
  const activities = createJiraActivities(config, store, async () => state.record, async (url, options) => {
    assert.equal(url.origin, jiraBase);
    assert.equal(options.headers.Authorization, config.authorization);
    assert.equal(options.redirect, 'error');
    const path = url.pathname.split('/').slice(6).join('/');
    const { method = 'GET', body } = options;
    const content = body && JSON.parse(body);
    state.requests.push([method, path]);
    if (!path && method === 'GET') return Response.json(state.issue);
    if (!path && method === 'PUT') {
      Object.assign(state.issue.fields, content.fields);
      return new Response(null, { status: 204 });
    }
    if (path === 'transitions' && method === 'GET') {
      return Response.json({ transitions: [{ id: '11', to: { name: 'In Progress' } }] });
    }
    if (path === 'transitions' && method === 'POST') {
      assert.deepEqual(content, { transition: { id: '11' } });
      state.issue.fields.status.name = 'In Progress';
      if (state.loseTransition) {
        state.loseTransition = false;
        throw new TypeError('Lost transition response');
      }
      return new Response(null, { status: 204 });
    }
    if (path === 'remotelink' && method === 'POST') {
      state.links.set(content.globalId, content.object);
      return Response.json({}, { status: 201 });
    }
    if (path === 'comment' && method === 'GET') {
      assert.equal(url.searchParams.get('expand'), 'properties');
      const startAt = Number(url.searchParams.get('startAt'));
      const comments = state.hideComments ? [] : state.comments;
      return Response.json({ total: comments.length, comments: comments.slice(startAt, startAt + 1) });
    }
    if (path === 'comment' && method === 'POST') {
      if (state.refuseComment) {
        state.refuseComment = false;
        throw new TypeError('Connection refused', { cause: { code: 'ECONNREFUSED' } });
      }
      if (state.rateLimitComment) {
        state.rateLimitComment = false;
        return Response.json({}, { status: 429 });
      }
      state.comments.push({ id: String(state.comments.length + 1), ...content });
      if (state.loseComment) {
        state.loseComment = false;
        throw new TypeError('Lost comment response');
      }
      return Response.json({}, { status: 201 });
    }
    if (path.startsWith('comment/') && method === 'PUT') {
      const comment = state.comments.find(({ id }) => id === path.split('/')[1]);
      Object.assign(comment, content);
      return Response.json(comment);
    }
    assert.fail(`Unexpected Jira request ${method} ${path}`);
  });
  return { activities, state };
}

test('Lead admission uses current Ready state, registration, project, labels and Run number', async () => {
  for (const change of [
    ({ record }) => { record.readiness.canAcceptWork = false; },
    ({ record }) => { record.project.jira.projectKey = 'OTHER'; },
    ({ issue }) => { issue.fields.project.key = 'OTHER'; },
    ({ issue }) => { issue.fields.status.name = 'In Progress'; },
    ({ issue }) => { issue.fields.labels.push('disengaged'); },
    ({ issue }) => { issue.fields.customfield_10001 = 2; },
  ]) {
    const { activities, state } = await jiraFixture();
    change(state);
    assert.equal(await activities.admitJiraRun(identity), null);
    assert.equal(state.claims.size, 0);
    assert.ok(state.requests.every(([method]) => method === 'GET'));
  }
  const { activities, state } = await jiraFixture();
  const admission = await activities.admitJiraRun(identity);
  assert.ok(admission);
  assert.deepEqual(await activities.admitJiraRun(identity), admission);
  assert.equal(await activities.admitJiraRun({ ...identity, executionId: 'another-execution' }), null);
  assert.equal(state.claims.size, 1);
  state.issue.fields.customfield_10001 = 2;
  assert.ok(await activities.admitJiraRun({ ...identity, run: 2, workflowId: 'jira-lead/PILOT-1/2' }));
  assert.equal(state.claims.size, 2);
});

test('a committed transition and comment survive lost responses without duplicate writes', async () => {
  const { activities, state } = await jiraFixture();
  state.comments.push({ id: 'unrelated', body: { content: [] } });
  const pilot = await activities.admitJiraRun(identity);
  state.loseTransition = true;
  state.loseComment = true;
  await assert.rejects(activities.projectJiraIntake(identity, pilot, 'default'), /failed/i);
  await assert.rejects(activities.projectJiraIntake(identity, pilot, 'default'), /failed/i);
  state.hideComments = true;
  await assert.rejects(activities.projectJiraIntake(identity, pilot, 'default'), /reconcil/i);
  assert.equal(state.comments.length, 2);
  state.hideComments = false;
  await activities.projectJiraIntake(identity, pilot, 'default');
  assert.equal(state.issue.fields.status.name, 'In Progress');
  assert.equal(state.issue.fields.customfield_10002, 'intake');
  assert.equal(state.links.size, 1);
  assert.equal(state.comments.length, 2);
  assert.match(JSON.stringify(state.comments[1].body), /In Progress.*intake.*history/);
  assert.deepEqual(state.comments[1].properties, [{ key: 'pc-erwin-run', value: { workflowId: identity.workflowId } }]);
  assert.equal(state.requests.filter(([method, path]) => method === 'POST' && path === 'transitions').length, 1);
  assert.equal(state.requests.filter(([method, path]) => method === 'POST' && path === 'comment').length, 1);
  assert.ok(state.requests.some(([method, path]) => method === 'PUT' && path === 'comment/2'));
});

test('a refused or rate-limited comment can be retried and an obsolete Run cannot project into a reopened Task', async () => {
  const { activities, state } = await jiraFixture();
  const pilot = await activities.admitJiraRun(identity);
  state.refuseComment = true;
  state.rateLimitComment = true;
  await assert.rejects(activities.projectJiraIntake(identity, pilot, 'default'), /before connecting/);
  await assert.rejects(activities.projectJiraIntake(identity, pilot, 'default'), /429/);
  await activities.projectJiraIntake(identity, pilot, 'default');
  assert.equal(state.comments.length, 1);
  state.issue.fields.customfield_10001 = 2;
  state.issue.fields.status.name = 'Ready';
  const previousWrites = state.requests.filter(([method]) => method !== 'GET').length;
  await activities.projectJiraIntake(identity, pilot, 'default');
  assert.equal(state.requests.filter(([method]) => method !== 'GET').length, previousWrites);
  assert.equal(state.issue.fields.status.name, 'Ready');
});


test('managed project Jira routing uses its own cloud ID or direct site instead of the global tenant', async () => {
  const { createJiraActivities } = await import('../dist/jira-activities.js');
  for (const [cloudId, expectedOrigin, expectedPath] of [
    ['12345678-1234-1234-1234-123456789abc', 'https://api.atlassian.com', '/ex/jira/12345678-1234-1234-1234-123456789abc/rest/api/3/issue/SECOND-1'],
    [null, 'https://second.atlassian.net', '/rest/api/3/issue/SECOND-1'],
  ]) {
    const record = {
      version: 1,
      readiness: { canAcceptWork: true },
      project: { jira: { baseUrl: 'https://second.atlassian.net', projectKey: 'SECOND', cloudId } },
    };
    const requests = [];
    const activities = createJiraActivities({
      runField: 'customfield_10001', stepField: 'customfield_10002', temporalUi: 'http://127.0.0.1:8233',
      authorization: 'Basic synthetic', cloudId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    }, {
      async claim() { return true; },
      async reserveComment() { return true; },
      async releaseComment() {},
    }, async () => record, async (url) => {
      requests.push(url);
      return Response.json({ key: 'SECOND-1', fields: {
        project: { key: 'SECOND' }, status: { name: 'Ready' }, labels: [], customfield_10001: 1,
      } });
    });
    const admitted = await activities.admitJiraRun({ jiraKey: 'SECOND-1', run: 1, workflowId: 'jira-lead/SECOND-1/1', executionId: 'execution-1' });
    assert.ok(admitted);
    assert.equal(requests[0].origin, expectedOrigin);
    assert.ok(requests[0].pathname.startsWith(expectedPath));
    assert.ok(!requests[0].pathname.includes('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'));
  }
});

test('the Jira webhook distinguishes an actual Ready transition from a current-state observation', async (t) => {
  const { registerJiraWebhook } = await import('../dist/jira-webhook.js');
  const app = Fastify();
  t.after(() => app.close());
  const statuses = [];
  await app.register(registerJiraWebhook, { deliveryStore: fixtureWebhookDeliveryStore(),
    secret,
    runField: 'customfield_10001',
    async routeRun() {},
    async recordStatus(jiraKey, status, occurredAt, transitionedTo) {
      statuses.push([jiraKey, status, occurredAt?.toISOString(), transitionedTo]);
    },
  });
  const send = async (payload) => app.inject({
    method: 'POST', url: '/webhooks/jira', payload,
    headers: { 'content-type': 'application/json', 'x-hub-signature': signature(payload) },
  });

  const observation = JSON.stringify({
    webhookEvent: 'jira:issue_updated', timestamp: 1766000000000,
    issue: { key: 'PILOT-3', fields: { status: { name: 'Ready' } } },
  });
  assert.equal((await send(observation)).statusCode, 204);
  const transition = JSON.stringify({
    webhookEvent: 'jira:issue_updated', timestamp: 1766000060000,
    issue: { key: 'PILOT-3', fields: { status: { name: 'Ready' } } },
    changelog: { items: [{ field: 'status', fromString: 'Open', toString: 'Ready' }] },
  });
  assert.equal((await send(transition)).statusCode, 204);
  const createdReady = JSON.stringify({
    webhookEvent: 'jira:issue_created', timestamp: 1766000120000,
    issue: { key: 'PILOT-4', fields: { status: { name: 'Ready' } } },
  });
  assert.equal((await send(createdReady)).statusCode, 204);

  assert.deepEqual(statuses, [
    ['PILOT-3', 'ready', new Date(1766000000000).toISOString(), null],
    ['PILOT-3', 'ready', new Date(1766000060000).toISOString(), 'ready'],
    ['PILOT-4', 'ready', new Date(1766000120000).toISOString(), 'ready'],
  ]);
});

test('signed Ready webhooks route allocation and never directly start a stale reopened or blank Run', async (t) => {
  const { registerJiraWebhook } = await import('../dist/jira-webhook.js');
  const app = Fastify();
  t.after(() => app.close());
  const allocations = [];
  const routed = [];
  const edits = [];
  await app.register(registerJiraWebhook, { deliveryStore: fixtureWebhookDeliveryStore(),
    secret, runField: 'customfield_10001',
    routeRun: async (run) => { routed.push(run); },
    routeAllocation: async (key) => { allocations.push(key); },
    handleEdit: async (edit) => { edits.push(edit); },
  });
  const send = (key, run, status, labels = [], previous = null) => {
    const payload = JSON.stringify({
      webhookEvent: 'jira:issue_updated', timestamp: Date.now(),
      issue: { key, fields: { status: { name: status }, labels, customfield_10001: run } },
      ...(previous ? { changelog: { id: 'reopen', items: [{ field: 'status', fromString: previous, toString: status }] } } : {}),
    });
    return app.inject({ method: 'POST', url: '/webhooks/jira', payload,
      headers: { 'content-type': 'application/json', 'x-hub-signature': signature(payload) } });
  };
  assert.equal((await send('PILOT-11', null, 'Ready')).statusCode, 202);
  assert.equal((await send('PILOT-12', 1, 'Waiting', [], 'Done')).statusCode, 202);
  assert.equal((await send('PILOT-12', 1, 'Ready', [], 'Waiting')).statusCode, 202);
  assert.equal((await send('PILOT-13', null, 'Ready', ['disengaged'])).statusCode, 204);
  assert.deepEqual(allocations, ['PILOT-11', 'PILOT-12']);
  assert.equal(routed.length, 0);
  assert.equal(edits.length, 1);
});

test('Lead revalidates the configured trigger label before claiming a scheduled Jira Run', async () => {
  const { activities, state } = await jiraFixture();
  state.record.project.jira.triggerLabel = 'agent';
  assert.equal(await activities.admitJiraRun(identity), null);
  state.issue.fields.labels.push('agent');
  assert.ok(await activities.admitJiraRun(identity));
});

test('production Jira remote link and idempotent comment point to authenticated Task detail instead of Temporal UI', async () => {
  const { activities, state } = await jiraFixture('https://erwin.example.test');
  const pilot = await activities.admitJiraRun(identity);
  await activities.projectJiraIntake(identity, pilot, 'default');
  await activities.projectJiraIntake(identity, pilot, 'default');
  assert.equal(state.links.size, 1);
  assert.equal(state.links.get('pc-erwin:' + identity.workflowId).url, 'https://erwin.example.test/dashboard/tasks/PILOT-1/1');
  assert.equal(state.comments.length, 1);
  const content = JSON.stringify(state.comments[0].body);
  assert.match(content, /Erwin Task detail/);
  assert.match(content, /https:\/\/erwin\.example\.test\/dashboard\/tasks\/PILOT-1\/1/);
  assert.equal(content.includes('127.0.0.1'), false);
});
