import assert from 'node:assert/strict';
import { test } from 'node:test';

const planSha256 = 'a'.repeat(64);

test('exact plan approval revision unlocks only the approved current plan hash', async () => {
  const { planApprovalProblem } = await import('../dist/risk-gate.js');
  const approved = { gate: 'plan-approval', revision: planSha256, actor: 'U1', action: 'approve', decidedAt: new Date(0).toISOString() };
  assert.equal(planApprovalProblem(planSha256, approved), null);
  assert.match(planApprovalProblem(planSha256, { ...approved, revision: 'b'.repeat(64) }), /does not match the current plan revision/);
  assert.match(planApprovalProblem(planSha256, undefined), /has no approved current plan revision/);
  assert.match(planApprovalProblem(planSha256, { ...approved, action: 'reject', reason: 'revise' }), /has no approved current plan revision/);
});

test('risk-only Test writer requirement and native execution guard follow triage and reassessment', async () => {
  const { nativeImplementationPermitted, testWriterRequired } = await import('../dist/risk-gate.js');
  const risky = { risk: { isRisky: true, requiresTestWriter: true } };
  const ordinary = { risk: { isRisky: false, requiresTestWriter: false } };
  assert.equal(testWriterRequired(risky), true);
  assert.equal(testWriterRequired(ordinary), false);
  assert.equal(testWriterRequired(undefined), false);

  assert.equal(nativeImplementationPermitted('native', ordinary), true);
  assert.equal(nativeImplementationPermitted('subagent-driven', ordinary), false);
  assert.equal(nativeImplementationPermitted('native', risky), false);
  assert.equal(nativeImplementationPermitted('subagent-driven', risky), false);
});
