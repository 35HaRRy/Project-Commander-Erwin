import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { test } from 'node:test';

function workerNode(script) {
  return execFileSync('docker', ['compose', 'exec', '-T', 'worker', 'node', '--input-type=module', '-'],
    { encoding: 'utf8', timeout: 20_000, input: script }).trim();
}

test('postgres scheduler store persists configuration, leases atomically and releases capacity exactly once', () => {
  const suffix = randomInt(100000, 1000000);
  const script = `
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    const { Pool } = require('pg');
    const { pgTaskSchedulerStore } = require('./dist/task-scheduler-store.js');
    const key = (name) => 'S${suffix}-' + name;
    const pool = new Pool({ connectionString: 'postgresql://control_writer:local-control-writer@postgres:5432/erwin' });
    try {
      const store = pgTaskSchedulerStore(pool);
      const starting = await store.readConfig();
      if (starting.find(({ scope, key }) => scope === 'global' && key === '')?.limit !== 2) throw new Error('global starting limit missing');
      if (starting.find(({ scope, key }) => scope === 'project' && key === '')?.limit !== 1) throw new Error('project starting limit missing');
      if (starting.find(({ scope, key }) => scope === 'module' && key === '')?.limit !== 1) throw new Error('module starting limit missing');
      await store.configureLimit({ scope: 'project', key: 'S${suffix}A', limit: 2, actor: 'compose-test' });
      await store.configureLimit({ scope: 'project', key: 'S${suffix}B', limit: 2, actor: 'compose-test' });
      const base = {
        run: 1,
        priority: 'high',
        readyAt: '2026-12-15T10:00:00.000Z',
        plannedFiles: ['src/payments/ledger.ts'],
      };
      const payload = (name) => ({ dispatch: { type: 'simulated', input: { jiraKey: key(name), run: 1, scenario: 'success' } } });
      await store.enqueue({ ...base, jiraKey: key('1'), projectKey: 'S${suffix}A', payload: payload('1') });
      const duplicate = await store.enqueue({ ...base, jiraKey: key('1'), projectKey: 'S${suffix}A', payload: payload('1') });
      if (duplicate.created) throw new Error('duplicate enqueue inserted a second Task');
      const enqueued = await store.readTask({ jiraKey: key('1'), run: 1 });
      const enqueuedAt = new Date(enqueued.enqueuedAt).getTime();
      const startedAt = new Date(enqueuedAt + 300000);
      const finishedAt = new Date(enqueuedAt + 600000);
      await store.enqueue({ ...base, jiraKey: key('2'), projectKey: 'S${suffix}B', priority: 'low', plannedFiles: ['src/reporting/report.ts'], payload: payload('2') });
      const leased = await store.leaseEligible({ now: new Date(enqueuedAt + 1), batchSize: 2 });
      if (leased.length !== 2) throw new Error('independent projects did not lease together');
      if (!await store.markStarted(leased[0], leased[0].leaseToken, 'execution-' + leased[0].jiraKey, startedAt)) {
        throw new Error('valid lease was not marked running');
      }
      const finishes = await Promise.all([
        store.finish(leased[0], 'failed', 'implementation failed', finishedAt),
        store.finish(leased[0], 'failed', 'duplicate finish', new Date(finishedAt.getTime() + 1000)),
      ]);
      if (finishes.filter(({ capacityReleased }) => capacityReleased).length !== 1) {
        throw new Error('capacity release was not exactly once under concurrency');
      }
      const events = await store.events(leased[0]);
      if (events.filter(({ event }) => event === 'capacity-released').length !== 1) {
        throw new Error('capacity release event count was not exactly one');
      }
      const persisted = await store.readTask(leased[0]);
      if (persisted.status !== 'failed' || persisted.queueTimeMs !== 300000) throw new Error('terminal task state or queue time was not persisted');
      if (persisted.plannedFiles.join(',') !== 'src/payments/ledger.ts') throw new Error('planned files were not persisted');
      const fixturePayload = (name, file) => ({
        dispatch: {
          type: 'simulated',
          input: { jiraKey: key(name), run: 1, scenario: 'success', plan: { subtasks: [{ id: 'fixture', files: [file] }] } },
        },
      });
      await store.enqueue({
        run: 1,
        priority: 'high',
        readyAt: '2026-12-15T10:00:00.000Z',
        jiraKey: key('3'),
        projectKey: 'S${suffix}A',
        payload: fixturePayload('3', 'src/payments/ledger.ts'),
      });
      const fixtureTask = await store.readTask({ jiraKey: key('3'), run: 1 });
      if (fixtureTask.modules.join(',') !== 'src/payments') throw new Error('fixture files did not derive scheduler modules');
      if (fixtureTask.plannedFiles.join(',') !== 'src/payments/ledger.ts') throw new Error('fixture files did not derive planned files');
      let rejected = false;
      try {
        await store.updatePlan({ jiraKey: key('3'), run: 1 }, { plannedFiles: ['src/reporting/report.ts'], planRevision: 'plan-2' });
      } catch {
        rejected = true;
      }
      if (!rejected) throw new Error('mismatched fixture plan update was not rejected');
      const updated = await store.updatePlan({ jiraKey: key('3'), run: 1 }, {
        plannedFiles: ['src/reporting/report.ts'],
        planRevision: 'plan-2',
        payload: fixturePayload('3', 'src/reporting/report.ts'),
      });
      if (updated.plannedFiles.join(',') !== 'src/reporting/report.ts') throw new Error('planned file update was not persisted');
      if (updated.payload.dispatch.input.plan.subtasks[0].files[0] !== 'src/reporting/report.ts') {
        throw new Error('replacement dispatch payload was not persisted');
      }
      await store.finish(leased[1], 'cancelled', 'compose test cleanup');
      await store.finish({ jiraKey: key('3'), run: 1 }, 'cancelled', 'compose test cleanup');
      console.log('ok');
    } finally {
      await pool.end();
    }
  `;
  assert.equal(workerNode(script), 'ok');
});

test('postgres Jira scheduler intake deduplicates races, respects scoped holds, and serializes post-plan module overlaps', () => {
  const suffix = randomInt(100000, 1000000);
  const script = `
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    const { Pool } = require('pg');
    const { pgTaskSchedulerStore } = require('./dist/task-scheduler-store.js');
    const { enqueueJiraRun } = require('./dist/jira-scheduler-intake.js');
    const pool = new Pool({ connectionString: 'postgresql://control_writer:local-control-writer@postgres:5432/erwin' });
    const projA = 'JA${suffix}';
    const projB = 'JB${suffix}';
    const projC = 'JC${suffix}';
    const keyA = projA + '-1';
    const keyB = projB + '-1';
    const keyC = projC + '-1';
    const leasedTasks = [];
    const store = pgTaskSchedulerStore(pool);
    try {
      await store.configureLimit({ scope: 'global', limit: 3, actor: 'compose-jira-test' });
      // Race 6 concurrent enqueues (simulating webhook + reconciliation bursts) for the same Run.
      const raced = await Promise.all(
        Array.from({ length: 6 }, () => enqueueJiraRun(store, {
          jiraKey: keyA, run: 1, projectKey: projA, priority: 'high', readyAt: '2026-12-15T10:00:00.000Z',
        })),
      );
      if (raced.filter((r) => r.created).length !== 1) throw new Error('concurrent Jira enqueues did not deduplicate to 1');
      await enqueueJiraRun(store, { jiraKey: keyB, run: 1, projectKey: projB, priority: 'high', readyAt: '2026-12-15T10:00:01.000Z' });
      await enqueueJiraRun(store, { jiraKey: keyC, run: 1, projectKey: projC, priority: 'high', readyAt: '2026-12-15T10:00:02.000Z' });

      // Scoped hold on projA (limit 0) lets projB and projC lease while projA waits.
      await store.configureLimit({ scope: 'project', key: projA, limit: 0, actor: 'compose-jira-test' });
      const firstLease = await store.leaseEligible({ batchSize: 3 });
      leasedTasks.push(...firstLease);
      const firstKeys = firstLease.map((t) => t.jiraKey).sort();
      if (firstKeys.join(',') !== [keyB, keyC].sort().join(',')) {
        throw new Error('scoped hold failed: leased ' + firstKeys.join(','));
      }

      // Release hold on projA and lease it alongside projB and projC.
      await store.configureLimit({ scope: 'project', key: projA, limit: 1, actor: 'compose-jira-test' });
      const secondLease = await store.leaseEligible({ batchSize: 3 });
      leasedTasks.push(...secondLease);
      if (secondLease.length !== 1 || secondLease[0].jiraKey !== keyA) {
        throw new Error('projA did not lease after lifting hold');
      }

      const taskA = secondLease[0];
      const taskB = firstLease.find((t) => t.jiraKey === keyB);
      const taskC = firstLease.find((t) => t.jiraKey === keyC);
      await store.markStarted(taskA, taskA.leaseToken, 'exec-' + keyA);
      await store.markStarted(taskB, taskB.leaseToken, 'exec-' + keyB);
      await store.markStarted(taskC, taskC.leaseToken, 'exec-' + keyC);

      // Race overlapping post-plan file/module claims between taskA and taskB, while unrelated taskC claims its own module.
      const [claimA, claimB, claimC] = await Promise.all([
        store.claimPlanFiles(taskA, taskA.leaseToken, { plannedFiles: ['src/payments/ledger.ts'], planRevision: 'rev-a' }),
        store.claimPlanFiles(taskB, taskB.leaseToken, { plannedFiles: ['src/payments/refund.ts'], planRevision: 'rev-b' }),
        store.claimPlanFiles(taskC, taskC.leaseToken, { plannedFiles: ['src/reporting/summary.ts'], planRevision: 'rev-c' }),
      ]);
      if (!claimC.acquired) throw new Error('unrelated module did not progress');
      if (Number(claimA.acquired) + Number(claimB.acquired) !== 1) {
        throw new Error('overlapping post-plan claims did not serialize atomically');
      }
      const winner = claimA.acquired ? taskA : taskB;
      const waiter = claimA.acquired ? taskB : taskA;
      const waiterFiles = claimA.acquired ? ['src/payments/refund.ts'] : ['src/payments/ledger.ts'];

      // Finish winner; waiter now acquires cleanly.
      await store.finishLease(winner, winner.leaseToken, 'completed', 'done');
      const retryClaim = await store.claimPlanFiles(waiter, waiter.leaseToken, { plannedFiles: waiterFiles, planRevision: 'rev-retry' });
      if (!retryClaim.acquired) throw new Error('waiter did not acquire after winner finished');
      console.log('ok');
    } finally {
      for (const task of leasedTasks) {
        await store.finish(task, 'cancelled', 'compose jira test cleanup').catch(() => undefined);
      }
      await store.configureLimit({ scope: 'global', limit: 2, actor: 'compose-jira-test-cleanup' }).catch(() => undefined);
      await pool.end();
    }
  `;
  assert.equal(workerNode(script), 'ok');
});
