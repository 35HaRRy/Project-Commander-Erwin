import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { defaultStage1Bundle } from './dist/triage-rules.js';
import { createTriageRunner, pgTriageStore } from './dist/triage-store.js';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const store = pgTriageStore(pool);
const jiraKey = `PIN-${randomInt(1, 1_000_000_000)}`;
const run1 = { jiraKey, run: 1, workflowId: `lead/${jiraKey}/1`, executionId: randomUUID() };
const run2 = { jiraKey, run: 2, workflowId: `lead/${jiraKey}/2`, executionId: randomUUID() };
const task = { jiraKey, title: 'Refactor dashboard metrics formatter', workType: 'standard-feature' };
const plan = {
  subtasks: [
    { id: 's1', files: ['src/a.ts'] },
    { id: 's2', files: ['src/b.ts'] },
    { id: 's3', files: ['src/c.ts'] },
  ],
};

let currentBundle = defaultStage1Bundle();
const runner = createTriageRunner(store, () => currentBundle);

try {
  const first = await runner.runTriage(run1, task);
  assert.equal(first.pinned.versions.rules, 'stage1-rules@1.0.0');
  assert.equal(first.outcome.routing.effort, 'medium');

  const updated = defaultStage1Bundle();
  updated.versions.rules = 'stage1-rules@2.0.0';
  updated.versions.routing = 'stage1-routing@2.0.0';
  updated.rules.executionMode.minIndependentSubtasks = 5;
  updated.routing.tiers.mid.effort = 'high';
  currentBundle = updated;

  // Active Run 1 keeps its pinned v1 bundle during plan reassessment.
  const reassessed1 = await runner.runPlanReassessment(run1, plan);
  assert.equal(reassessed1.pinned.versions.rules, 'stage1-rules@1.0.0');
  assert.equal(reassessed1.outcome.mode, 'subagent-driven');

  // New Run 2 picks up the changed v2 bundle.
  const second = await runner.runTriage(run2, task);
  assert.equal(second.pinned.versions.rules, 'stage1-rules@2.0.0');
  assert.equal(second.outcome.routing.effort, 'high');
  const reassessed2 = await runner.runPlanReassessment(run2, plan);
  assert.equal(reassessed2.pinned.versions.rules, 'stage1-rules@2.0.0');
  assert.equal(reassessed2.outcome.mode, 'native');

  const view1 = await store.readRunTriage(run1);
  const view2 = await store.readRunTriage(run2);
  assert.notEqual(view1.pinned.bundleSha256, view2.pinned.bundleSha256);
  assert.equal(view1.decisions.length, 2);
  assert.equal(view2.decisions.length, 2);
  console.log(`PostgreSQL pin isolation verified for ${jiraKey}: Run 1 kept v1, Run 2 used v2`);
} finally {
  await pool.end();
}
