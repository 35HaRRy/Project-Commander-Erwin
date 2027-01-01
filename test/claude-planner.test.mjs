import './fixtures/native-transport-preload.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const fixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url));

const plan = {
  specification: '# Plan\n\n## Goal\n\nDo the planned work.\n\n## Scope\n\nScoped.\n\n## Verification\n\nVerified.',
  acceptanceCriteria: ['A validated plan is stored'],
  subtasks: [{ id: 'implement', files: ['src/feature.ts'], module: 'core', needsSeparateContext: true }],
  intendedFiles: ['src/feature.ts'],
};

async function plannerCwd() {
  const cwd = await mkdtemp(join(tmpdir(), 'erwin-planner-acp-'));
  await writeFile(join(cwd, 'package.json'), '{"name":"planner-workspace"}\n');
  return cwd;
}

test('Claude Code ACP planner reads project code and writes only scoped plan artifacts', async () => {
  const { runClaudeCodePlanner } = await import('../dist/claude-planner.js');
  const cwd = await plannerCwd();
  const result = await runClaudeCodePlanner({
    command: process.execPath,
    args: [fixture, 'planner'],
    cwd,
    env: { ...process.env, FAKE_ACP_PLAN_JSON: JSON.stringify(plan) },
    jiraKey: 'PILOT-11',
    prompt: 'Produce the exact JSON plan.',
  });

  assert.equal(result.sessionId, 'sess-fake-acp-agent');
  assert.equal(result.stopReason, 'end_turn');
  assert.deepEqual(result.output, plan);
  await assert.rejects(() => stat(join(cwd, 'specs/PILOT-11/specification.md')));
  await assert.rejects(() => stat(join(cwd, 'src/evil.ts')));

  const { writeTaskPlanArtifacts } = await import('../dist/claude-planner.js');
  await writeTaskPlanArtifacts(cwd, 'PILOT-11', result.output);
  assert.equal(await readFile(join(cwd, 'specs/PILOT-11/specification.md'), 'utf8'), `${plan.specification}\n`);
  assert.equal(await readFile(join(cwd, 'specs/PILOT-11/acceptance-criteria.md'), 'utf8'), '- A validated plan is stored\n');
  assert.equal(await readFile(join(cwd, 'specs/PILOT-11/subtasks.md'), 'utf8'), '```json\n' + JSON.stringify(plan.subtasks, null, 2) + '\n```\n');
  assert.equal(await readFile(join(cwd, 'specs/PILOT-11/intended-files.json'), 'utf8'), '[\n  "src/feature.ts"\n]\n');
});



test('Claude Code ACP planner stops before artifact writes when cancellation is requested', async () => {
  const { runClaudeCodePlanner, PlannerCancelledError } = await import('../dist/claude-planner.js');
  const cwd = await plannerCwd();
  const controller = new AbortController();
  const pending = runClaudeCodePlanner({
    command: process.execPath,
    args: [fixture, 'planner-hang'],
    cwd,
    env: { ...process.env },
    jiraKey: 'PILOT-11',
    prompt: 'Produce the exact JSON plan.',
    cancellationSignal: controller.signal,
  });
  setTimeout(() => controller.abort(), 25).unref();
  await assert.rejects(pending, (error) => error instanceof PlannerCancelledError);
  await assert.rejects(() => stat(join(cwd, 'specs/PILOT-11/specification.md')));
});

test('host artifact materialization rejects a linked scoped parent directory', async () => {
  const { writeTaskPlanArtifacts } = await import('../dist/claude-planner.js');
  const cwd = await plannerCwd();
  await mkdir(join(cwd, 'src'));
  await mkdir(join(cwd, 'specs'));
  await symlink('../src', join(cwd, 'specs/PILOT-11'), 'dir');

  await assert.rejects(() => writeTaskPlanArtifacts(cwd, 'PILOT-11', plan), /linked directories/);
  await assert.rejects(() => stat(join(cwd, 'src/specification.md')));
});

test('Claude Code ACP planner rejects malformed agent output before persistence', async () => {
  const { runClaudeCodePlanner } = await import('../dist/claude-planner.js');
  const cwd = await plannerCwd();
  await assert.rejects(() => runClaudeCodePlanner({
    command: process.execPath,
    args: [fixture, 'planner'],
    cwd,
    env: { ...process.env, FAKE_ACP_PLAN_JSON: JSON.stringify({ ...plan, implementationNotes: 'write code' }) },
    jiraKey: 'PILOT-11',
    prompt: 'Produce the exact JSON plan.',
  }), /unsupported field/);
  await assert.rejects(() => stat(join(cwd, 'specs/PILOT-11/specification.md')));
});
