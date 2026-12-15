import assert from 'node:assert/strict';
import { test } from 'node:test';

const plan = {
  specification: '# Plan\n\n## Goal\n\nDo the planned work.',
  acceptanceCriteria: ['A validated plan is stored'],
  subtasks: [{ id: 'implement', files: ['src/feature.ts'] }],
  intendedFiles: ['src/feature.ts'],
};

test('Claude Code ACP planner runs read-only and returns a validated exact-shape plan', async () => {
  const { runClaudeCodePlanner } = await import('../dist/claude-planner.js');
  const result = await runClaudeCodePlanner({
    command: process.execPath,
    args: ['test/fixtures/fake-acp-agent.mjs', 'planner'],
    cwd: process.cwd(),
    env: { ...process.env, FAKE_ACP_PLAN_JSON: JSON.stringify(plan) },
    jiraKey: 'PILOT-11',
    prompt: 'Produce the exact JSON plan.',
  });

  assert.equal(result.sessionId, 'sess-fake-acp-agent');
  assert.equal(result.stopReason, 'end_turn');
  assert.deepEqual(result.output, plan);
});

test('Claude Code ACP planner rejects malformed agent output before persistence', async () => {
  const { runClaudeCodePlanner } = await import('../dist/claude-planner.js');
  await assert.rejects(() => runClaudeCodePlanner({
    command: process.execPath,
    args: ['test/fixtures/fake-acp-agent.mjs', 'planner'],
    cwd: process.cwd(),
    env: { ...process.env, FAKE_ACP_PLAN_JSON: JSON.stringify({ ...plan, implementationNotes: 'write code' }) },
    jiraKey: 'PILOT-11',
    prompt: 'Produce the exact JSON plan.',
  }), /unsupported field/);
});
