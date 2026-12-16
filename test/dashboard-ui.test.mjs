import assert from 'node:assert/strict';
import { test } from 'node:test';

test('queue fixtures use fixed synthetic data and time for reproducible captures', async () => {
  const { fixtureQueue, fixtureNow } = await import('../dist/dashboard-ui-contract.js');
  const queue = fixtureQueue('queue');
  assert.equal(fixtureNow, '2026-12-16T12:00:00.000Z');
  assert.equal(queue.generatedAt, fixtureNow);
  assert.deepEqual(queue.projects, ['ALPHA', 'BETA']);
  assert.equal(queue.items.length, 2);
  assert.deepEqual(queue.items.map((item) => item.gate), ['pr-approval', 'plan-approval']);
  assert.equal(queue.items[0].waitingMs, 3 * 60 * 60 * 1000);
  assert.equal(queue.items[1].waitingMs, 90 * 60 * 1000);
  assert.equal(fixtureQueue('empty').items.length, 0);
});

test('task detail fixture carries plan PR CI and independent review evidence', async () => {
  const { fixtureTaskDetail } = await import('../dist/dashboard-ui-contract.js');
  const detail = fixtureTaskDetail('BETA-42', 2);
  assert.equal(detail.status, 'Awaiting Human');
  assert.equal(detail.pendingDecision.gate, 'pr-approval');
  assert.equal(detail.plan.planSha256.length, 64);
  assert.equal(detail.prApproval.target.number, 73);
  assert.equal(detail.prApproval.rounds[0].evidence.ci.status, 'verified');
  assert.equal(detail.prApproval.rounds[0].evidence.independentReview.status, 'approved');
  assert.equal(detail.timeline.at(-1).step, 'human-approval');
});

test('decision validation requires a visible rejection reason before submit', async () => {
  const { validateDecisionInput } = await import('../dist/dashboard-ui-contract.js');
  assert.equal(validateDecisionInput({ action: 'approve', reason: '' }), null);
  assert.equal(validateDecisionInput({ action: 'reject', reason: '  ' }), 'A rejection reason is required.');
  assert.equal(validateDecisionInput({ action: 'reject', reason: 'Needs correction' }), null);
});

test('decision outcome messages make duplicate and stale Slack answers explicit', async () => {
  const { decisionOutcomeMessage } = await import('../dist/dashboard-ui-contract.js');
  const current = { actor: 'U123456', action: 'reject', reason: 'Already rejected in Slack', decidedAt: '2026-12-16T11:00:00.000Z' };
  assert.match(decisionOutcomeMessage({ status: 'duplicate', current }), /already recorded/i);
  assert.match(decisionOutcomeMessage({ status: 'duplicate', current }), /U123456/);
  assert.match(decisionOutcomeMessage({ status: 'stale', current }), /stale/i);
  assert.match(decisionOutcomeMessage({ status: 'accepted', current }), /recorded/i);
});

test('fixture modes cover loading empty error and stale states', async () => {
  const { fixtureModeCopy } = await import('../dist/dashboard-ui-contract.js');
  assert.equal(fixtureModeCopy.loading.title, 'Loading dashboard data');
  assert.equal(fixtureModeCopy.empty.title, 'No decisions waiting');
  assert.equal(fixtureModeCopy.error.title, 'Dashboard data unavailable');
  assert.match(fixtureModeCopy.stale.title, /already recorded|stale/i);
});
