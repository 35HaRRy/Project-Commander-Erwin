import { fixtureWebhookDeliveryStore } from '../dist/webhook-delivery.js';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerJiraWebhook } from '../dist/jira-webhook.js';
import { registerSlackDecision } from '../dist/slack-decision.js';
import { registerDashboardStatic } from '../dist/dashboard-static.js';

const jiraSecret = 'test-only-jira-secret';
const fields = { customfield_10001: 7, status: { name: 'Ready' }, labels: [] };
const jiraRaw = (key = 'ALPHA-8') => JSON.stringify({ webhookEvent: 'jira:issue_updated', issue: { key, fields } });
const jiraSignature = (body, secret = jiraSecret) => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
const jiraPost = (app, body, signature = jiraSignature(body), extraHeaders = {}) => app.inject({
  method: 'POST', url: '/webhooks/jira', payload: body,
  headers: { 'content-type': 'application/json', 'x-hub-signature': signature, ...extraHeaders },
});

test('unset/blank Jira secrets fail closed even when an empty-key HMAC is syntactically valid', async (t) => {
  for (const secret of ['', '   ', undefined]) {
    const app = Fastify();
    t.after(() => app.close());
    let dispatches = 0;
    await app.register(registerJiraWebhook, { deliveryStore: fixtureWebhookDeliveryStore(), secret, runField: 'customfield_10001', async routeRun() { dispatches++; } });
    assert.equal((await jiraPost(app, jiraRaw(), jiraSignature(jiraRaw(), secret ?? ''))).statusCode, 401);
    assert.equal(dispatches, 0);
  }
});

test('signed Jira replay never dispatches again, including concurrent deliveries with forged delivery headers', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  let dispatches = 0;
  let edits = 0;
  let statuses = 0;
  await app.register(registerJiraWebhook, { deliveryStore: fixtureWebhookDeliveryStore(),
    secret: jiraSecret, runField: 'customfield_10001',
    async recordStatus() { statuses++; },
    async handleEdit() { edits++; },
    async routeAllocation() { dispatches++; started.resolve(); await gate.promise; },
    async routeRun() { assert.fail('must route allocation'); },
  });
  const raw = jiraRaw();
  const pending = jiraPost(app, raw, jiraSignature(raw), { 'x-atlassian-webhook-identifier': 'original' });
  await started.promise;
  try {
    const replay = await jiraPost(app, raw, jiraSignature(raw), { 'x-atlassian-webhook-identifier': 'forged-other-id' });
    assert.equal(replay.statusCode, 503, 'busy requests are not acknowledged until original settles');
    assert.equal(replay.headers['retry-after'], '1');
    assert.equal(dispatches, 1);
    assert.equal(statuses, 1);
  } finally { gate.resolve(); }
  assert.equal((await pending).statusCode, 202);
  const replay = await jiraPost(app, raw, jiraSignature(raw), { 'x-atlassian-webhook-identifier': 'another-id' });
  assert.equal(replay.statusCode, 202);
  assert.equal(replay.headers['x-erwin-webhook-replay'], 'true');
  assert.equal(dispatches, 1);
  assert.equal(statuses, 1);
  const edit = JSON.stringify({
    webhookEvent: 'jira:issue_updated', issue: { key: 'ALPHA-8', fields: { ...fields, description: 'changed' } },
    changelog: { id: 'edit-1', items: [{ field: 'description', fromString: 'old', toString: 'changed' }] },
  });
  assert.equal((await jiraPost(app, edit)).statusCode, 202);
  assert.equal((await jiraPost(app, edit)).headers['x-erwin-webhook-replay'], 'true');
  assert.equal(edits, 1);
  assert.equal(statuses, 2);
});

test('a verified Slack transport replay cannot submit the decision or send feedback again', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const binding = { jiraKey: 'ALPHA-8', run: 7, executionId: '11111111-2222-4333-8444-555555555555', gate: 'human-approval', revision: 'rev-1' };
  const payload = { type: 'block_actions', team: { id: 'T123' }, user: { id: 'U123' },
    response_url: 'https://hooks.slack.com/actions/synthetic', trigger_id: 'synthetic',
    actions: [{ action_id: 'decision:approve', value: JSON.stringify(binding), action_ts: '1.0001' }],
  };
  const ts = 1_800_000_000;
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const signature = (timestamp) => 'v0=' + createHmac('sha256', jiraSecret).update(`v0:${timestamp}:${body}`).digest('hex');
  let submitted = 0;
  await app.register(registerSlackDecision, { deliveryStore: fixtureWebhookDeliveryStore(), secret: jiraSecret, team: 'T123', supervisor: 'U123', now: () => ts * 1000,
    submit: async () => { submitted++; return { status: 'accepted', current: null }; },
  });
  const send = (timestamp = ts) => app.inject({ method: 'POST', url: '/webhooks/slack/decisions', payload: body,
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-signature': signature(timestamp), 'x-slack-request-timestamp': String(timestamp) } });
  assert.equal((await send()).statusCode, 200);
  const replay = await send();
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.headers['x-erwin-webhook-replay'], 'true');
  assert.deepEqual(replay.json(), { response: {} });
  const reSigned = await send(ts + 1);
  assert.equal(reSigned.headers['x-erwin-webhook-replay'], 'true', 'a re-signed retry of the identical interaction is still a replay');
  assert.equal(submitted, 1);
});

test('fixture unsigned edits require explicit nonproduction mode and switch, never a missing secret alone', async () => {
  const { allowUnsignedJiraEditsForTest } = await import('../dist/http-security.js');
  for (const env of [
    {}, { ERWIN_DEPLOYMENT_MODE: 'development' }, { ERWIN_ALLOW_UNSIGNED_JIRA_EDITS: 'true' },
    { ERWIN_DEPLOYMENT_MODE: 'production', ERWIN_ALLOW_UNSIGNED_JIRA_EDITS: 'true' },
    { ERWIN_DEPLOYMENT_MODE: 'test', ERWIN_ALLOW_UNSIGNED_JIRA_EDITS: 'true', JIRA_WEBHOOK_SECRET: 'signed' },
  ]) assert.equal(allowUnsignedJiraEditsForTest(env), false);
  assert.equal(allowUnsignedJiraEditsForTest({ ERWIN_DEPLOYMENT_MODE: 'test', ERWIN_ALLOW_UNSIGNED_JIRA_EDITS: 'true' }), true);
  assert.equal(allowUnsignedJiraEditsForTest({ ERWIN_DEPLOYMENT_MODE: 'development', ERWIN_ALLOW_UNSIGNED_JIRA_EDITS: 'true' }), true);
});

test('HTTP security headers preserve dashboard assets and HSTS requires a trusted HTTPS transport', async (t) => {
  const { registerHttpSecurity, trustedHttpProxies } = await import('../dist/http-security.js');
  assert.equal(trustedHttpProxies({}), false);
  assert.throws(() => trustedHttpProxies({ ERWIN_TRUSTED_HTTP_PROXIES: '0.0.0.0/0' }), /proxy/i);
  assert.throws(() => trustedHttpProxies({ ERWIN_TRUSTED_HTTP_PROXIES: 'true' }), /proxy/i);
  const app = Fastify({ trustProxy: trustedHttpProxies({ ERWIN_TRUSTED_HTTP_PROXIES: '10.5.0.2' }) });
  t.after(() => app.close());
  registerHttpSecurity(app);
  await registerDashboardStatic(app);
  const send = (remoteAddress, proto, url = '/dashboard/') => app.inject({
    method: 'GET', url, remoteAddress, headers: { 'x-forwarded-proto': proto },
  });
  const response = await send('203.0.113.2', 'https');
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['strict-transport-security'], undefined);
  assert.equal(response.headers['x-frame-options'], 'DENY');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.match(response.headers['content-security-policy'], /script-src 'self';/);
  assert.match(response.headers['content-security-policy'], /style-src 'self' 'unsafe-inline';/);
  assert.match(response.headers['content-security-policy'], /frame-ancestors 'none'/);
  const trusted = await send('10.5.0.2', 'https');
  assert.match(trusted.headers['strict-transport-security'], /max-age=31536000/);
  assert.equal((await send('10.5.0.2', 'http')).headers['strict-transport-security'], undefined);
  const assets = [...response.body.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map(m => m[1]);
  assert.ok(assets.length >= 2);
  for (const asset of assets) {
    const res = await send('10.5.0.2', 'https', asset);
    assert.equal(res.statusCode, 200, asset);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.match(res.headers['content-type'], /javascript|css/);
  }
});

test('endpoint-specific pre-body throttling handles genuine signed bursts, rejects excess and ignores forged forwarded IPs', async (t) => {
  const { registerHttpSecurity } = await import('../dist/http-security.js');
  const app = Fastify();
  t.after(() => app.close());
  let now = 0;
  let dispatched = 0;
  registerHttpSecurity(app, { now: () => now, limits: { jira: 4, slack: 2, auth: 3 } });
  await app.register(registerJiraWebhook, { deliveryStore: fixtureWebhookDeliveryStore(), secret: jiraSecret, runField: 'customfield_10001', async routeRun() { dispatched++; } });
  app.post('/webhooks/slack/decisions', async () => ({ ok: true }));
  app.post('/api/auth/login', async () => ({ ok: true }));
  for (let i = 0; i < 4; i++) assert.equal((await jiraPost(app, jiraRaw('ALPHA-' + (i+1)))).statusCode, 202);
  const limited = await jiraPost(app, jiraRaw('ALPHA-12'), jiraSignature(jiraRaw('ALPHA-12')), { 'x-forwarded-for': '198.51.100.88' });
  assert.equal(limited.statusCode, 429);
  assert.ok(Number(limited.headers['retry-after']) > 0);
  assert.equal(dispatched, 4);
  for (let i = 0; i < 2; i++) assert.equal((await app.inject({ method: 'POST', url: '/webhooks/slack/decisions' })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/webhooks/slack/decisions' })).statusCode, 429);
  for (let i = 0; i < 3; i++) assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login' })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login?random=1' })).statusCode, 429);
  now += 60_000;
  assert.equal((await jiraPost(app, jiraRaw('ALPHA-12'))).statusCode, 202);
  assert.equal(dispatched, 5);
});

test('receipt-store outages fail closed; explicit handler failure is retryable without weakening replay protection or leaking telemetry', async (t) => {
  const { createIngressAudit } = await import('../dist/ingress-observability.js');
  const { TelemetryExporter } = await import('../dist/telemetry.js');
  const logs = [];
  const exported = [];
  const telemetry = new TelemetryExporter('http://collector.invalid/v1/traces', async (_url, options) => {
    exported.push(JSON.parse(options.body));
    throw new Error('synthetic collector failure: not a real network call');
  });
  const audit = createIngressAudit({ info: (event) => logs.push(event) }, telemetry);
  const store = fixtureWebhookDeliveryStore();
  let failClaim = true;
  let attempts = 0;
  const app = Fastify();
  t.after(() => app.close());
  await app.register(registerJiraWebhook, { secret: jiraSecret, runField: 'customfield_10001', audit,
    deliveryStore: {
      async claim(delivery) { if (failClaim) throw new Error('DB unavailable'); return store.claim(delivery); },
      settle: store.settle,
    },
    async routeRun() { if (++attempts === 1) throw new Error('synthetic handler failure PRIVATE-SECRET'); },
  });
  const body = JSON.stringify({ webhookEvent: 'jira:issue_updated', issue: { key: 'ALPHA-10', fields: {
    ...fields, description: 'PRIVATE-PAYLOAD-DO-NOT-EXPORT' } } });
  assert.equal((await jiraPost(app, body, jiraSignature(body, 'wrong-secret'))).statusCode, 401);
  assert.equal((await jiraPost(app, body)).statusCode, 500);
  assert.equal(attempts, 0);
  failClaim = false;
  assert.equal((await jiraPost(app, body)).statusCode, 500);
  assert.equal((await jiraPost(app, body)).statusCode, 202);
  assert.equal((await jiraPost(app, body)).headers['x-erwin-webhook-replay'], 'true');
  assert.equal(attempts, 2);
  await telemetry.flush();
  assert.ok(telemetry.dropped > 0);
  assert.deepEqual(logs.map(event => event.outcome), ['invalid-signature', 'failed', 'failed', 'retried', 'accepted', 'replay']);
  assert.equal(logs[0].deliveryDigest, undefined);
  assert.equal(logs[0].jiraKey, undefined);
  const retried = logs.find(e => e.outcome === 'retried');
  assert.equal(retried.attempt, 2);
  assert.equal(retried.jiraKey, 'ALPHA-10');
  assert.equal(retried.run, 7);
  const output = JSON.stringify({ logs, exported });
  for (const sensitive of [jiraSecret, jiraSignature(body), 'PRIVATE-PAYLOAD-DO-NOT-EXPORT', 'PRIVATE-SECRET', 'wrong-secret']) {
    assert.ok(!output.includes(sensitive));
  }
});

test('an uncertain receipt settlement is never admitted again based on the age of an in-flight delivery', async () => {
  const { verifyJiraDelivery, processVerifiedDelivery } = await import('../dist/webhook-delivery.js');
  const body = Buffer.from(jiraRaw());
  const delivery = verifyJiraDelivery(body, jiraSignature(body), jiraSecret);
  const inner = fixtureWebhookDeliveryStore();
  const store = { claim: inner.claim, async settle() { throw new Error('ambiguous completion acknowledgement'); } };
  let dispatch = 0;
  await assert.rejects(processVerifiedDelivery(store, delivery, {}, undefined, async () => ++dispatch), /ambiguous/);
  assert.equal((await processVerifiedDelivery(inner, delivery, {}, undefined, async () => ++dispatch)).status, 'busy');
  assert.equal(dispatch, 1);
});

test('OAuth state cookies honor configured HTTPS or trusted proxy TLS, never an untrusted forwarding header', async (t) => {
  const { registerAuthApi } = await import('../dist/auth-api.js');
  const { createInMemoryAuthStore } = await import('../dist/auth-store.js');
  const { trustedHttpProxies } = await import('../dist/http-security.js');
  const app = Fastify({ trustProxy: trustedHttpProxies({ ERWIN_TRUSTED_HTTP_PROXIES: '10.5.0.2' }) });
  t.after(() => app.close());
  await registerAuthApi(app, {
    store: createInMemoryAuthStore(),
    oauth: { publicOrigin: 'http://127.0.0.1:3000', github: {
      clientId: 'synthetic', clientSecret: 'synthetic', authorizeUrl: 'https://github.com/login/oauth/authorize',
      tokenUrl: 'https://github.com/login/oauth/access_token', userUrl: 'https://api.github.com/user', emailsUrl: 'https://api.github.com/user/emails',
    } },
  });
  for (const [remoteAddress, secure] of [['203.0.113.3', false], ['10.5.0.2', true]]) {
    const response = await app.inject({
      method: 'GET', url: '/api/auth/login/github', remoteAddress, headers: { 'x-forwarded-proto': 'https' },
    });
    assert.equal(response.statusCode, 302);
    assert.equal(/(?:;\s*)Secure(?:;|$)/.test(String(response.headers['set-cookie'])), secure);
  }
});

test('master budget-hold Slack actions remain authorized, revision-scoped and replay-fenced after integration', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const submitted = [];
  const ts = 1_800_000_000;
  const binding = {
    jiraKey: 'ALPHA-8', run: 7, executionId: '11111111-2222-4333-8444-555555555555',
    checkpointId: 'budget:5:1', step: 'implement',
  };
  const user = { id: 'U123' };
  await app.register(registerSlackDecision, {
    deliveryStore: fixtureWebhookDeliveryStore(), secret: jiraSecret, team: 'T123', supervisor: 'ULEGACY',
    now: () => ts * 1000,
    async authorizeSlackUser({ teamId, slackUserId, projectKey }) {
      return teamId === 'T123' && slackUserId === 'U123' && projectKey === 'ALPHA' ? { actor: 'operator@example.test' } : null;
    },
    async submit() { assert.fail('budget holds must be scoped recovery commands'); },
    async submitRecovery(command) {
      submitted.push(command);
      return { status: 'accepted', command: command.command, checkpoint: null, detail: 'synthetic budget decision' };
    },
  });
  const send = (payload, timestamp = ts, secret = jiraSecret) => {
    const body = new URLSearchParams({ payload: JSON.stringify({ team: { id: 'T123' }, user, ...payload }) }).toString();
    const signature = 'v0=' + createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex');
    return app.inject({ method: 'POST', url: '/webhooks/slack/decisions', payload: body, headers: {
      'content-type': 'application/x-www-form-urlencoded', 'x-slack-signature': signature, 'x-slack-request-timestamp': String(timestamp),
    } });
  };
  const button = (action) => ({
    type: 'block_actions', trigger_id: 'trigger-' + action,
    response_url: 'https://hooks.slack.com/actions/test',
    actions: [{ action_id: 'recovery:' + action, value: JSON.stringify(binding), action_ts: 'action-' + action }],
  });
  assert.equal((await send(button('increase-25'), ts, 'forged')).statusCode, 401);
  assert.equal((await send({ ...button('increase-25'), user: { id: 'UOTHER' } })).statusCode, 403);
  assert.equal(submitted.length, 0);
  for (const action of ['increase-25', 'remind', 'wait-reset']) {
    assert.equal((await send(button(action))).statusCode, 200);
    const call = submitted.at(-1);
    assert.equal(call.budgetAction, action);
    assert.equal(call.command, 'continue');
    assert.equal(call.actor, 'operator@example.test');
    assert.equal(call.checkpointId, binding.checkpointId);
    assert.equal(call.executionId, binding.executionId);
    assert.match(call.commandId, new RegExp(':' + action + ':'));
    const replay = await send(button(action), ts + 1);
    assert.equal(replay.headers['x-erwin-webhook-replay'], 'true');
    assert.deepEqual(replay.json(), { response: {} });
  }
  assert.equal(submitted.length, 3);
  const modal = (await send(button('custom'))).json().open;
  assert.equal(modal.view.callback_id, 'erwin-budget-custom');
  assert.deepEqual(JSON.parse(modal.view.private_metadata), binding);
  const replayModal = await send(button('custom'), ts + 1);
  assert.equal(replayModal.headers['x-erwin-webhook-replay'], 'true');
  assert.equal(replayModal.json().open, undefined);
  assert.equal(submitted.length, 3);
  const submission = (value) => ({
    type: 'view_submission', trigger_id: 'custom-amount-' + value,
    view: { ...modal.view, state: { values: { reason: { reason: { value } } } } },
  });
  assert.equal((await send(submission('0'))).json().response.response_action, 'errors');
  assert.equal((await send({ ...submission('123'), user: { id: 'UOTHER' } })).statusCode, 403);
  assert.equal(submitted.length, 3);
  assert.deepEqual((await send(submission('123'))).json(), { response: { response_action: 'clear' } });
  assert.deepEqual(submitted.at(-1), {
    jiraKey: binding.jiraKey, run: binding.run, executionId: binding.executionId,
    checkpointId: binding.checkpointId, command: 'continue', budgetAction: 'custom', extraBudgetMicros: 123,
    actor: 'operator@example.test', channel: 'slack', commandId: `slack-custom:${binding.executionId}:${binding.checkpointId}:123`,
  });
  assert.equal((await send(submission('123'), ts + 1)).headers['x-erwin-webhook-replay'], 'true');
  assert.equal(submitted.length, 4);
});
