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
