import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { ScheduleOverlapPolicy, ScheduleAlreadyRunning } = require('@temporalio/client');

test('background ticks have stable IDs, durable interval specs, and skip overlap', () => {
  const { backgroundScheduleOptions } = require('../dist/background-schedules');
  const schedules = backgroundScheduleOptions({ SCHEDULER_POLL_MS: '2000', STUCK_WORK_CHECK_INTERVAL_MS: '9000' });
  assert.deepEqual(schedules.map(s => [s.scheduleId, s.action.workflowType, s.spec.intervals[0].every]), [
    ['pc-erwin-task-scheduler', 'taskSchedulerTickWorkflow', 2000],
    ['pc-erwin-stuck-work', 'stuckWorkTickWorkflow', 9000],
  ]);
  assert.ok(schedules.every(s => s.action.taskQueue === 'maintenance' && s.policies.overlap === ScheduleOverlapPolicy.SKIP));
  assert.throws(() => backgroundScheduleOptions({ SCHEDULER_POLL_MS: '0' }), /SCHEDULER_POLL_MS/);
});

test('concurrent registration never creates another schedule or alters operator pauses and API has no background timers', async () => {
  const { ensureBackgroundSchedules } = require('../dist/background-schedules');
  const ids = new Set();
  let attempts = 0;
  const client = { async create(options) {
    attempts++;
    if (ids.has(options.scheduleId)) throw new ScheduleAlreadyRunning('exists', options.scheduleId);
    ids.add(options.scheduleId);
  } };
  await Promise.all([ensureBackgroundSchedules(client, {}), ensureBackgroundSchedules(client, {})]);
  assert.equal(attempts, 4);
  assert.equal(ids.size, 2);
  const api = readFileSync(new URL('../src/api.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(api, /setInterval\(/);
});
