import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseJiraIntakeRun } from '../dist/jira-run-allocation.js';

const evidence = {
  latestRun: 0, pendingReopen: null, connectedAt: '2026-12-20T00:00:00Z',
  readyTransitionAt: null, triggerLabel: null, projectReady: true, existingNumberedWork: false,
};
const issue = { status: 'Ready', labels: [], run: null, createdAt: '2026-12-21T00:00:00Z' };

test('a new eligible blank task allocates Run 1; old backlog, invalid numbers and existing history do not', () => {
  assert.deepEqual(chooseJiraIntakeRun(issue, evidence), { action: 'use', run: 1, write: true });
  assert.equal(chooseJiraIntakeRun({ ...issue, createdAt: '2026-12-19T00:00:00Z' }, evidence).action, 'skip');
  assert.deepEqual(chooseJiraIntakeRun({ ...issue, createdAt: '2026-12-19T00:00:00Z' }, { ...evidence, backlogApproved: true }), { action: 'use', run: 1, write: true });
  for (const run of [0, '1', 1.5, -1, 2147483648]) {
    assert.equal(chooseJiraIntakeRun({ ...issue, run }, evidence).action, 'skip');
  }
  assert.equal(chooseJiraIntakeRun(issue, { ...evidence, latestRun: 2 }).action, 'skip');
  assert.deepEqual(chooseJiraIntakeRun({ ...issue, run: 7 }, { ...evidence, existingNumberedWork: true }), { action: 'use', run: 7, write: false });
});

test('pending reopen allocation waits for Ready, validates trigger and consumes the same number once', () => {
  const pending = { ...evidence, latestRun: 1, pendingReopen: { previousRun: 1, allocatedRun: 2 }, triggerLabel: 'agent' };
  assert.equal(chooseJiraIntakeRun({ ...issue, run: 1, status: 'Waiting', labels: ['agent'] }, pending).action, 'skip');
  assert.equal(chooseJiraIntakeRun({ ...issue, run: 1, labels: ['agent', 'disengaged'] }, pending).action, 'skip');
  assert.equal(chooseJiraIntakeRun({ ...issue, run: 1 }, pending).action, 'skip');
  assert.deepEqual(chooseJiraIntakeRun({ ...issue, run: 1, labels: ['agent'] }, pending), { action: 'use', run: 2, write: true });
  assert.deepEqual(chooseJiraIntakeRun({ ...issue, run: 2, labels: ['agent'] }, pending), { action: 'use', run: 2, write: false });
  assert.equal(chooseJiraIntakeRun({ ...issue, run: 3, labels: ['agent'] }, pending).action, 'skip');
});
