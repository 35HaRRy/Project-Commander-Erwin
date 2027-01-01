import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const identity = { jiraKey: 'DEMO-7', run: 2, workflowId: 'lead/DEMO-7/2', executionId: 'execution-id' };
const request = {
  gate: 'human-approval', revision: 'revision-2', reason: 'Review the proposed change',
  evidenceUrl: 'https://example.com/evidence', actions: ['approve', 'reject'],
};
const actor = 'U123456';
const choice = { jiraKey: identity.jiraKey, run: identity.run, executionId: identity.executionId,
  gate: request.gate, revision: request.revision, actor, action: 'approve' };
const day = 24 * 60 * 60 * 1000;

test('only the first valid authorized decision wins and stale replies show the current outcome', () => {
  const { createDecisionGate } = require('../dist/human-decision');
  const gate = createDecisionGate(identity, request, actor, () => 86_400_000);
  assert.deepEqual(gate.submit({ ...choice, actor: 'UOTHER' }), { status: 'unauthorized' });
  for (const wrong of [{ jiraKey: 'DEMO-8' }, { run: 3 }, { executionId: 'other' },
    { gate: 'plan' }, { revision: 'revision-1' }]) {
    assert.deepEqual(gate.submit({ ...choice, ...wrong }), { status: 'stale', current: null });
  }
  assert.deepEqual(gate.submit({ ...choice, action: 'start-as-is' }), { status: 'invalid', current: null });
  assert.deepEqual(gate.submit({ ...choice, action: 'reject', reason: '  ' }), { status: 'invalid', current: null });
  const current = { actor, action: 'approve', decidedAt: '1970-01-02T00:00:00.000Z',
    gate: request.gate, revision: request.revision };
  assert.deepEqual(gate.submit(choice), { status: 'accepted', current });
  assert.deepEqual(gate.submit({ ...choice, action: 'reject', reason: 'Please revise' }),
    { status: 'duplicate', current });
  assert.deepEqual(gate.submit({ ...choice, revision: 'revision-1' }), { status: 'stale', current });
  assert.deepEqual(gate.submit({ ...choice, actor: 'UOTHER' }), { status: 'unauthorized' });
});

test('reminders at 24 hours and every seven days never cancel a delayed decision', async () => {
  const { createDecisionGate, waitForDecision } = require('../dist/human-decision');
  let time = 0;
  const gate = createDecisionGate(identity, request, actor, () => time);
  const sent = [];
  const outcome = await waitForDecision(gate, (reminder) => sent.push([reminder, time]), async (timeout) => {
    if (time + timeout >= 23 * day) {
      time = 23 * day;
      gate.submit({ ...choice, action: 'reject', reason: '  Please revise  ' });
      return true;
    }
    time += timeout;
    return false;
  }, () => time);
  assert.deepEqual(sent, [[0, 0], [1, day], [2, 8 * day], [3, 15 * day], [4, 22 * day]]);
  assert.deepEqual(outcome, { actor, action: 'reject', reason: 'Please revise',
    decidedAt: '1970-01-24T00:00:00.000Z', gate: request.gate, revision: request.revision });
});


test('clarity decisions require grill answers and persist the selected missing-information path', () => {
  const { createDecisionGate } = require('../dist/human-decision');
  const clarityRequest = {
    gate: 'clarity-gate', revision: 'missing-description-acceptance', reason: 'Missing information requires a choice',
    evidenceUrl: 'https://example.com/readiness', actions: ['grill', 'start-as-is'],
  };
  const gate = createDecisionGate(identity, clarityRequest, actor, () => 1000);
  const clearChoice = { ...choice, gate: clarityRequest.gate, revision: clarityRequest.revision };

  assert.deepEqual(gate.submit({ ...clearChoice, action: 'grill' }), { status: 'invalid', current: null });
  assert.deepEqual(gate.submit({ ...clearChoice, action: 'grill', reason: '  ' }), { status: 'invalid', current: null });
  const grilled = gate.submit({ ...clearChoice, action: 'grill', reason: 'Use the existing event log.' });
  assert.equal(grilled.status, 'accepted');
  assert.deepEqual(grilled.current, {
    actor, action: 'grill', reason: 'Use the existing event log.', decidedAt: '1970-01-01T00:00:01.000Z',
    gate: clarityRequest.gate, revision: clarityRequest.revision,
  });

  const second = createDecisionGate(identity, clarityRequest, actor, () => 2000);
  const started = second.submit({ ...clearChoice, action: 'start-as-is' });
  assert.equal(started.status, 'accepted');
  assert.equal(started.current.action, 'start-as-is');
  assert.equal(started.current.reason, undefined);
});


test('the same revision can receive a fresh decision in a later decision round', async () => {
  const { createDecisionGate } = require('../dist/human-decision');
  const first = createDecisionGate(identity, { ...request, decisionRound: 1 }, actor, () => 1000);
  const second = createDecisionGate(identity, { ...request, decisionRound: 2 }, actor, () => 2000);
  assert.equal(first.submit({ ...choice, decisionRound: 1 }).status, 'accepted');
  assert.equal(second.submit({ ...choice, decisionRound: 1 }).status, 'stale');
  const fresh = second.submit({ ...choice, decisionRound: 2, action: 'reject', reason: 'Review it again' });
  assert.equal(fresh.status, 'accepted');
  assert.equal(fresh.current.decisionRound, 2);

  const { decisionStore } = require('../dist/decision-store');
  const inserts = [];
  const store = decisionStore({
    async query(sql, values) {
      if (String(sql).includes('INSERT INTO human_decisions')) inserts.push({ sql: String(sql), values });
      return { rows: [], rowCount: 1 };
    },
  });
  await store.recordHumanDecision(identity, { ...fresh.current, decisionRound: 2 });
  assert.equal(inserts.length, 1);
  assert.match(inserts[0].sql, /decision_round/);
  assert.equal(inserts[0].values[9], 2);
});

test('record the verified winning channel without accepting a second channel answer', async () => {
  const { createDecisionGate } = require('../dist/human-decision');
  const gate = createDecisionGate(identity, request, actor, () => 1000);
  const replies = await Promise.all([
    Promise.resolve().then(() => gate.submit({ ...choice, actor: 'linked@example.test', verifiedByServer: true, channel: 'slack' })),
    Promise.resolve().then(() => gate.submit({ ...choice, actor: 'operator@example.test', verifiedByServer: true, channel: 'dashboard',
      action: 'reject', reason: 'Do not merge' })),
  ]);
  assert.deepEqual(replies.map(x => x.status), ['accepted', 'duplicate']);
  assert.equal(replies[0].current.channel, 'slack');
  assert.deepEqual(replies[1].current, replies[0].current);
});

test('authorized channel submitter uses the persisted owning workflow before intake events and rejects unverified callers', async () => {
  const { createDecisionSubmitter } = require('../dist/decision-service');
  const calls = [];
  const submitted = [];
  const pool = { async query(sql, values) {
    calls.push({sql, values});
    return {rows: [{workflow_id: 'jira-lead/DEMO-7/2'}]};
  }};
  const submit = createDecisionSubmitter({
    pool, connection: {async withDeadline(_deadline, work) { return work(); }},
    temporal: {workflow: {getHandle(workflowId, executionId) {
      submitted.push({workflowId, executionId});
      return {async executeUpdate(name, opts) {
        submitted.push({name, reply: opts.args[0]});
        return {status: 'accepted', current: null};
      }};
    }}},
  });
  assert.deepEqual(await submit({...choice, channel: 'dashboard'}), {status: 'unauthorized'});
  assert.equal(calls.length, 0);
  const reply = {...choice, verifiedByServer: true, channel: 'dashboard'};
  assert.equal((await submit(reply)).status, 'accepted');
  assert.match(calls[0].sql, /human_decision_requests/);
  assert.match(calls[0].sql, /FROM jira_runs WHERE jira_key = \$1 AND run = \$2 AND execution_id = \$3/);
  assert.deepEqual(calls[0].values, [identity.jiraKey, identity.run, identity.executionId, choice.gate, choice.revision, 1]);
  assert.equal(submitted[0].workflowId, 'jira-lead/DEMO-7/2');
  assert.equal(submitted[0].executionId, identity.executionId);
  assert.deepEqual(submitted[1].reply, reply);
});

test('durable cross-channel outcome emits one sanitized decision span and survives a collector outage', async () => {
  const { decisionStore } = require('../dist/decision-store');
  const { TelemetryExporter, withActivityTelemetry } = require('../dist/telemetry');
  const exported = [];
  const collector = new TelemetryExporter('http://127.0.0.1:4318/v1/traces', async (_url, options) => {
    exported.push(JSON.parse(options.body));
    throw new Error('synthetic collector unavailable');
  });
  let rows = 0;
  const store = decisionStore({async query(sql, values) {
    assert.match(sql, /ON CONFLICT DO NOTHING/);
    assert.equal(values[10], 'dashboard');
    return {rowCount: rows++ === 0 ? 1 : 0};
  }});
  const outcome = {gate: 'clarity-gate', revision: 'r1', decisionRound: 1, actor: 'private-actor@example.test',
    reason: 'PRIVATE_READINESS_ANSWER', action: 'grill', channel: 'dashboard', decidedAt: '2026-12-16T12:00:00.000Z'};
  for (const attempt of [1, 2]) {
    await withActivityTelemetry(collector, {...identity, projectKey: 'DEMO', activity: 'recordHumanDecision', attempt}, () =>
      store.recordHumanDecision(identity, outcome));
  }
  await collector.flush();
  const spans = exported.flatMap(batch => batch.resourceSpans.flatMap(resource => resource.scopeSpans.flatMap(scope => scope.spans)));
  assert.equal(spans.filter(span => span.name === 'lead.approval.decision').length, 1);
  assert.equal(spans.filter(span => span.name === 'lead.activity').length, 2);
  assert.equal(new Set(spans.map(span => span.traceId)).size, 1);
  assert.equal(JSON.stringify(exported).includes(outcome.reason), false);
  assert.equal(JSON.stringify(exported).includes(outcome.actor), false);
  assert.ok(collector.dropped >= 1);
});
