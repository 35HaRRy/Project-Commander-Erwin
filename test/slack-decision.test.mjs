import { fixtureWebhookDeliveryStore } from '../dist/webhook-delivery.js';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import Fastify from 'fastify';

const require = createRequire(import.meta.url);
const secret = 'synthetic-signing-secret';
const supervisor = 'U123456';
const team = 'T123456';
const now = 1_800_000_000;
const binding = { jiraKey: 'DEMO-7', run: 2, executionId: '4f341c33-ff90-4ece-9382-d3efb39d4f49',
  gate: 'human-approval', revision: 'revision-2' };
const outcome = { actor: supervisor, action: 'approve', gate: binding.gate, revision: binding.revision,
  decidedAt: new Date(now * 1000).toISOString() };
const interaction = (action = 'approve') => ({
  type: 'block_actions', team: { id: team }, user: { id: supervisor }, trigger_id: 'modal-trigger',
  response_url: 'https://hooks.slack.com/actions/T123456/456/synthetic',
  actions: [{ action_id: `decision:${action}`, value: JSON.stringify(binding) }],
});

function inject(app, value, { timestamp = now, invalidSignature = false } = {}) {
  const payload = new URLSearchParams({ payload: JSON.stringify(value) }).toString();
  const signature = createHmac('sha256', invalidSignature ? 'different' : secret)
    .update(`v0:${timestamp}:${payload}`).digest('hex');
  return app.inject({
    method: 'POST', url: '/webhooks/slack/decisions', payload,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-slack-request-timestamp': String(timestamp), 'x-slack-signature': `v0=${signature}`,
    },
  });
}

test('Slack DM includes Jira key, reason, evidence and only applicable actions bound to the exact Run', async () => {
  const { createSlackActivities } = require('../dist/slack-decision');
  const calls = [];
  const { notifyHumanDecision } = createSlackActivities({ url: 'http://n8n/webhook/decision', token: 'synthetic' },
    async (url, options) => {
      calls.push({ url, ...options, body: JSON.parse(options.body) });
      return new Response(null, { status: calls.length === 1 ? 502 : 204 });
    });
  const notification = { run: { ...binding, workflowId: 'lead/DEMO-7/2' }, supervisor, reminder: 2,
    request: { ...binding, reason: 'Approval required', evidenceUrl: 'https://example.com/evidence',
      actions: ['approve', 'reject'] } };
  await assert.rejects(notifyHumanDecision(notification), /HTTP 502/);
  await notifyHumanDecision(notification);
  assert.deepEqual(calls[0].body, calls[1].body);
  const { recipient, message } = calls[1].body;
  assert.equal(recipient, supervisor);
  assert.match(message.text, /DEMO-7.*Approval required/);
  assert.match(JSON.stringify(message.blocks), /https:\/\/example.com\/evidence/);
  assert.match(message.text, /Reminder/);
  const buttons = message.blocks.find((block) => block.type === 'actions').elements;
  assert.deepEqual(buttons.map((button) => button.action_id), ['decision:approve', 'decision:reject']);
  assert.deepEqual(buttons.map((button) => JSON.parse(button.value)), [binding, binding]);
});

test('Slack verifies the raw signature, freshness, workspace and supervisor before dispatch', async (t) => {
  const { registerSlackDecision } = require('../dist/slack-decision');
  const app = Fastify();
  t.after(() => app.close());
  const calls = [];
  await app.register(registerSlackDecision, { deliveryStore: fixtureWebhookDeliveryStore(), secret, supervisor, team, now: () => now * 1000,
    submit: async (reply) => { calls.push(reply); return { status: 'duplicate', current: outcome }; } });
  assert.equal((await inject(app, interaction(), { invalidSignature: true })).statusCode, 401);
  assert.equal((await inject(app, interaction(), { timestamp: now - 301 })).statusCode, 401);
  assert.equal((await inject(app, { ...interaction(), team: { id: 'TOTHER' } })).statusCode, 403);
  assert.equal((await inject(app, { ...interaction(), user: { id: 'UOTHER' } })).statusCode, 403);
  assert.equal((await inject(app, { ...interaction(), response_url: 'https://example.com/actions/fake' })).statusCode, 400);
  assert.equal(calls.length, 0);
  const result = await inject(app, interaction());
  assert.equal(result.statusCode, 200);
  assert.equal(result.json().responseUrl, interaction().response_url);
  assert.match(result.json().response.text, /already recorded.*approve/i);
  assert.deepEqual(calls, [{ ...binding, actor: supervisor, action: 'approve' }]);
});

test('Slack decisions accept underscore-bearing Jira keys', async (t) => {
  const { registerSlackDecision } = require('../dist/slack-decision');
  const app = Fastify();
  t.after(() => app.close());
  const calls = [];
  const underscoreBinding = { ...binding, jiraKey: 'DEMO_TEST-7' };
  await app.register(registerSlackDecision, { deliveryStore: fixtureWebhookDeliveryStore(), secret, supervisor, team, now: () => now * 1000,
    submit: async (reply) => { calls.push(reply); return { status: 'accepted', current: outcome }; } });
  const payload = interaction();
  payload.actions[0].value = JSON.stringify(underscoreBinding);
  const result = await inject(app, payload);
  assert.equal(result.statusCode, 200, result.body);
  assert.deepEqual(calls, [{ ...underscoreBinding, actor: supervisor, action: 'approve' }]);
});

test('Slack rejection uses a reason modal and stale submissions show the current outcome', async (t) => {
  const { registerSlackDecision } = require('../dist/slack-decision');
  const app = Fastify();
  t.after(() => app.close());
  const calls = [];
  await app.register(registerSlackDecision, { deliveryStore: fixtureWebhookDeliveryStore(), secret, supervisor, team, now: () => now * 1000,
    submit: async (reply) => {
      calls.push(reply);
      return { status: calls.length === 1 ? 'stale' : 'accepted', current: outcome };
    } });
  const modal = (await inject(app, interaction('reject'))).json().open;
  assert.equal(modal.trigger_id, 'modal-trigger');
  assert.deepEqual(JSON.parse(modal.view.private_metadata), binding);
  assert.equal(calls.length, 0);
  const rejection = {
    type: 'view_submission', team: { id: team }, user: { id: supervisor },
    view: { ...modal.view, state: { values: { reason: { reason: { value: ' ' } } } } },
  };
  assert.equal((await inject(app, rejection)).json().response.response_action, 'errors');
  assert.equal(calls.length, 0);
  rejection.view.state.values.reason.reason.value = 'Please revise';
  const stale = (await inject(app, rejection)).json().response;
  assert.equal(stale.response_action, 'update');
  assert.match(stale.view.blocks[0].text.text, /stale.*approve/i);
  assert.deepEqual(calls, [{ ...binding, actor: supervisor, action: 'reject', reason: 'Please revise' }]);
  const replay = await inject(app, rejection);
  assert.equal(replay.headers['x-erwin-webhook-replay'], 'true');
  assert.deepEqual(replay.json(), { response: {} });
  assert.equal(calls.length, 1);
  const accepted = await inject(app, { ...rejection, trigger_id: 'distinct-signed-submission' }, { timestamp: now + 1 });
  assert.equal(accepted.statusCode, 200);
  assert.deepEqual(accepted.json().response, { response_action: 'clear' });
});


test('Slack grilling uses an answer modal and submits the grill decision with its text', async (t) => {
  const { registerSlackDecision } = require('../dist/slack-decision');
  const app = Fastify();
  t.after(() => app.close());
  const calls = [];
  const grillBinding = { ...binding, gate: 'clarity-gate', revision: 'missing-items' };
  await app.register(registerSlackDecision, { deliveryStore: fixtureWebhookDeliveryStore(), secret, supervisor, team, now: () => now * 1000,
    submit: async (reply) => { calls.push(reply); return { status: 'accepted', current: { ...outcome, action: 'grill', reason: reply.reason } }; } });

  const opened = await inject(app, interaction('grill'));
  assert.equal(opened.statusCode, 200);
  const modal = opened.json().open;
  assert.equal(modal.view.callback_id, 'erwin-decision-grill');
  assert.ok(modal.view.title.text.length <= 24, `Slack modal title is too long: ${modal.view.title.text}`);
  assert.match(modal.view.blocks[0].label.text, /answer/i);
  assert.equal(calls.length, 0);

  const submission = {
    type: 'view_submission', team: { id: team }, user: { id: supervisor },
    view: { ...modal.view, private_metadata: JSON.stringify(grillBinding),
      state: { values: { reason: { reason: { value: 'Use PostgreSQL and keep scope small.' } } } } },
  };
  const response = await inject(app, submission);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().response, { response_action: 'clear' });
  assert.deepEqual(calls, [{ ...grillBinding, actor: supervisor, action: 'grill', reason: 'Use PostgreSQL and keep scope small.' }]);
});

test('Slack verification escalation sends the blocked handoff and PR evidence to the supervisor', async () => {
  const { createSlackActivities } = require('../dist/slack-decision');
  const calls = [];
  const { notifyVerificationEscalation } = createSlackActivities({ url: 'http://n8n/webhook/decision', token: 'synthetic' },
    async (url, options) => {
      calls.push({ url, ...options, body: JSON.parse(options.body) });
      return new Response(null, { status: 204 });
    });
  await notifyVerificationEscalation({
    run: { jiraKey: 'DEMO-7', run: 2 },
    supervisor,
    escalation: {
      status: 'blocked',
      round: 3,
      target: { number: 12, url: 'https://github.com/example/repo/pull/12', title: 'Implement DEMO-7', branch: 'pc-erwin/demo-7/run-2' },
      failures: [{ name: 'test', kind: 'tests', cause: 'check-failed', detail: 'unit tests failed', url: 'https://ci.example/test', staleIgnored: 1 }],
      handoff: 'Correct the implementation on the same branch/PR; the three-round limit is now reached.',
      surfacedAt: '2026-01-01T00:00:00.000Z',
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.recipient, supervisor);
  assert.match(calls[0].body.message.text, /DEMO-7 Run 2 is Blocked after verification round 3/);
  assert.match(calls[0].body.message.text, /test: unit tests failed/);
  assert.match(JSON.stringify(calls[0].body.message.blocks), /https:\/\/github.com\/example\/repo\/pull\/12/);
  assert.match(JSON.stringify(calls[0].body.message.blocks), /three-round limit/);
});

test('Slack independent review escalation sends blocking findings and PR evidence to the supervisor', async () => {
  const { createSlackActivities } = require('../dist/slack-decision');
  const calls = [];
  const { notifyIndependentReviewEscalation } = createSlackActivities({ url: 'http://n8n/webhook/decision', token: 'synthetic' },
    async (url, options) => {
      calls.push({ url, ...options, body: JSON.parse(options.body) });
      return new Response(null, { status: 204 });
    });
  await notifyIndependentReviewEscalation({
    run: { jiraKey: 'DEMO-7', run: 2 },
    supervisor,
    escalation: {
      status: 'blocked',
      reason: 'top-tier-rejected',
      round: 2,
      target: { number: 12, url: 'https://github.com/example/repo/pull/12', title: 'Implement DEMO-7', branch: 'pc-erwin/demo-7/run-2' },
      findings: [{ severity: 'critical', location: { path: 'src/feature.ts', line: 12 }, detail: 'unsafe behavior' }],
      handoff: 'The top tier implementation approach was rejected by independent review.',
      surfacedAt: '2026-01-01T00:00:00.000Z',
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.recipient, supervisor);
  assert.match(calls[0].body.message.text, /DEMO-7 Run 2 independent review is Blocked in round 2/);
  assert.match(calls[0].body.message.text, /critical at src\/feature\.ts:12: unsafe behavior/);
  assert.match(JSON.stringify(calls[0].body.message.blocks), /https:\/\/github.com\/example\/repo\/pull\/12/);
  assert.match(JSON.stringify(calls[0].body.message.blocks), /top tier implementation approach was rejected/);
});


test('Slack merge protection escalation notifies the supervisor before a blocked direct merge', async () => {
  const { createSlackActivities } = require('../dist/slack-decision');
  const calls = [];
  const { notifyMergeProtectionEscalation } = createSlackActivities({ url: 'http://n8n/webhook/decision', token: 'synthetic' },
    async (url, options) => {
      calls.push({ url, ...options, body: JSON.parse(options.body) });
      return new Response(null, { status: 204 });
    });
  await notifyMergeProtectionEscalation({
    run: { jiraKey: 'DEMO-22', run: 1 },
    supervisor,
    target: { number: 42, url: 'https://github.com/example/repo/pull/42' },
    detail: 'the target branch is not protected',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.recipient, supervisor);
  assert.match(calls[0].body.message.text, /DEMO-22 Run 1 is Blocked before merge/);
  assert.match(calls[0].body.message.text, /protections are unavailable/);
  assert.match(calls[0].body.message.text, /target branch is not protected/);
  assert.match(JSON.stringify(calls[0].body.message.blocks), /https:\/\/github.com\/example\/repo\/pull\/42/);
});


test('Slack decision buttons and callbacks preserve the decision round', async (t) => {
  const { createSlackActivities, registerSlackDecision } = require('../dist/slack-decision');
  const calls = [];
  const roundedBinding = { ...binding, decisionRound: 2 };
  const { notifyHumanDecision } = createSlackActivities({ url: 'http://n8n/webhook/decision', token: 'synthetic' },
    async (url, options) => {
      calls.push({ url, ...options, body: JSON.parse(options.body) });
      return new Response(null, { status: 204 });
    });
  await notifyHumanDecision({
    run: { ...binding, workflowId: 'lead/DEMO-7/2' }, supervisor, reminder: 0,
    request: { ...binding, decisionRound: 2, reason: 'Review again', evidenceUrl: 'https://example.com/evidence', actions: ['approve', 'reject'] },
  });
  const button = calls[0].body.message.blocks.find((block) => block.type === 'actions').elements[0];
  assert.deepEqual(JSON.parse(button.value), roundedBinding);

  const app = Fastify();
  t.after(() => app.close());
  const submissions = [];
  await app.register(registerSlackDecision, { deliveryStore: fixtureWebhookDeliveryStore(), secret, supervisor, team, now: () => now * 1000,
    submit: async (reply) => { submissions.push(reply); return { status: 'accepted', current: outcome }; } });
  const payload = interaction();
  payload.actions[0].value = JSON.stringify(roundedBinding);
  const response = await inject(app, payload);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(submissions, [{ ...roundedBinding, actor: supervisor, action: 'approve' }]);
});
