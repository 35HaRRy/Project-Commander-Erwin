import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pgJiraReconciliationStore } from '../dist/jira-reconciliation-store.js';

test('status correction uses a single checked-out connection, preserving writes across callback failures', async () => {
  let owned = false, locked = false;
  let reserved = false;
  const waiters = [], markers = [];
  const pool = {
    async query() {
      assert.fail('nested acquisition of the exhausted pool');
    },
    async connect() {
      if (owned) await new Promise(resolve => waiters.push(resolve));
      owned = true;
      return {
        async query(sql, args) {
          if (sql.includes('pg_advisory_lock(')) {
            assert.equal(locked, false);
            locked = true;
            return { rows: [] };
          }
          if (sql.includes('pg_advisory_unlock(')) {
            assert.equal(locked, true);
            locked = false;
            return { rows: [{ unlocked: true }] };
          }
          assert.equal(locked, true, 'database operations remain inside advisory lock');
          if (sql.includes('SELECT allocated_run')) return { rows: [] };
          if (sql.includes('INSERT INTO jira_status_corrections')) {
            markers.push(args);
            return { rows: [] };
          }
          if (sql.includes('SET comment_reserved = true')) {
            if (reserved) return { rowCount: 0 };
            reserved = true;
            return { rowCount: 1 };
          }
          if (sql.includes('SET comment_reserved = false')) {
            reserved = false;
            return { rowCount: 1 };
          }
          assert.fail(`Unexpected SQL: ${sql}`);
        },
        release(discard) {
          assert.equal(discard, false);
          assert.equal(locked, false);
          const next = waiters.shift();
          if (next) next();
          else owned = false;
        },
      };
    },
  };
  const store = pgJiraReconciliationStore(pool);
  const run = { jiraKey: 'PILOT-1', run: 1, workflowId: 'jira-lead/PILOT-1/1', executionId: 'old' };
  const first = store.withCorrectionLock(run.jiraKey, async (pendingRun, scoped) => {
    assert.equal(pendingRun, null);
    await scoped.recordCorrection({ ...run, fromStatus: 'Ready', toStatus: 'In Progress' });
    assert.equal(await scoped.reserveComment(run), true);
    throw new Error('lost external response');
  });
  const second = store.withCorrectionLock(run.jiraKey, async (_, scoped) => {
    assert.equal(await scoped.reserveComment(run), false, 'ambiguous POST retains reservation');
    await scoped.releaseComment(run);
    assert.equal(await scoped.reserveComment(run), true);
  });
  const results = await Promise.allSettled([first, second]);
  assert.equal(results[0].status, 'rejected');
  assert.equal(results[1].status, 'fulfilled');
  assert.deepEqual(markers, [['PILOT-1', 1, 'Ready', 'In Progress']]);
  assert.equal(owned, false);
  assert.equal(locked, false);
});
