import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

function compose(...args) {
  return execFileSync('docker', ['compose', ...args], { encoding: 'utf8', timeout: 120_000 });
}
function maintenanceNode(script) {
  return execFileSync('docker', ['compose', 'exec', '-T', 'maintenance-worker', 'node', '--input-type=module', '-'],
    { input: script, encoding: 'utf8', timeout: 120_000 });
}

test('real Temporal ticks share durable schedules and overlapping dispatches preserve a Project hold', () => {
  const output = maintenanceNode(`
    import assert from 'node:assert/strict';
    import { randomInt } from 'node:crypto';
    import { Client, Connection, ScheduleOverlapPolicy } from '@temporalio/client';
    import { Pool } from 'pg';
    import { pgTaskSchedulerStore } from './dist/task-scheduler-store.js';
    import { pgEmergencyControlsStore } from './dist/emergency-controls-store.js';
    import { ensureBackgroundSchedules, TASK_SCHEDULER_SCHEDULE_ID, STUCK_WORK_SCHEDULE_ID } from './dist/background-schedules.js';
    const connection = await Connection.connect({ address: process.env.TEMPORAL_ADDRESS });
    const temporal = new Client({ connection });
    const pool = new Pool({ connectionString: 'postgresql://control_writer:local-control-writer@postgres:5432/erwin' });
    const store = pgTaskSchedulerStore(pool);
    const controls = pgEmergencyControlsStore(pool);
    const suffix = randomInt(100000, 999999);
    const project = 'BG' + suffix;
    const heldProject = 'BH' + suffix;
    const open = { jiraKey: project + '-1', run: 1 };
    const held = { jiraKey: heldProject + '-1', run: 1 };
    const workflowId = 'lead/' + open.jiraKey + '/1';
    const abandoned = { jiraKey: 'BR' + suffix + '-1', run: 1 };
    const abandonedWorkflowId = 'lead/' + abandoned.jiraKey + '/1';
    const scheduler = temporal.schedule.getHandle(TASK_SCHEDULER_SCHEDULE_ID);
    const monitor = temporal.schedule.getHandle(STUCK_WORK_SCHEDULE_ID);
    try {
      await Promise.all([ensureBackgroundSchedules(temporal.schedule, {}), ensureBackgroundSchedules(temporal.schedule, {})]);
      for (const [handle, type] of [[scheduler, 'taskSchedulerTickWorkflow'], [monitor, 'stuckWorkTickWorkflow']]) {
        const details = await handle.describe();
        assert.equal(details.action.workflowType, type);
        assert.equal(details.policies.overlap, ScheduleOverlapPolicy.SKIP);
      }
      await scheduler.pause('fixture controls tick timing');
      for (let i = 0; i < 100; i++) {
        if ((await scheduler.describe()).info.runningActions.length === 0) break;
        await new Promise(resolve => setTimeout(resolve, 100));
        if (i === 99) assert.fail('scheduled tick did not drain');
      }
      await controls.activateHold({ scope: 'project', projectKey: heldProject, holdType: 'pause-intake', actor: 'fixture' });
      for (const [key, projectKey] of [[open, project], [held, heldProject]]) {
        await store.enqueue({ ...key, projectKey, priority: 'highest', readyAt: new Date(0).toISOString(),
          payload: { dispatch: { type: 'simulated', input: {
            ...key, scenario: 'success', plan: { subtasks: [{ id: 'fixture', files: ['src/' + projectKey + '.ts'] }] },
          } } } });
      }
      const tick = async (n) => temporal.workflow.execute('taskSchedulerTickWorkflow', {
        workflowId: 'fixture-bg-' + suffix + '-' + n, taskQueue: 'maintenance', workflowExecutionTimeout: '30 seconds',
      });
      await Promise.all([tick(1), tick(2)]);
      // A later duplicate after successful delivery cannot readmit the Run.
      await tick(3);
      const events = await store.events(open);
      assert.equal(events.filter(row => row.event === 'leased').length, 1, JSON.stringify(events));
      assert.equal(events.filter(row => row.event === 'started').length, 1, JSON.stringify(events));
      assert.equal((await temporal.workflow.getHandle(workflowId).describe()).workflowId, workflowId);
      assert.equal((await store.readTask(held)).status, 'queued');
      assert.equal((await store.events(held)).filter(row => row.event === 'leased').length, 0);
      // Simulate maintenance worker loss after Temporal accepted a start, but
      // before markStarted. No Lead worker polls this fixture-specific queue.
      await store.enqueue({ ...abandoned, projectKey: 'BR' + suffix, priority: 'highest',
        readyAt: new Date(0).toISOString(), payload: { dispatch: { type: 'simulated',
          input: { ...abandoned, plan: { subtasks: [{ id: 'fixture', files: ['other/' + suffix + '.ts'] }] } } } } });
      const abandonedLease = (await store.leaseEligible({ batchSize: 1 }))[0];
      assert.equal(abandonedLease.jiraKey, abandoned.jiraKey);
      const accepted = await temporal.workflow.start('lead', {
        workflowId: abandonedWorkflowId, taskQueue: 'fixture-unpolled-' + suffix,
        args: [{ ...abandoned, schedulerCapacity: { leaseToken: abandonedLease.leaseToken } }],
        memo: { schedulerLeaseToken: abandonedLease.leaseToken },
      });
      await pool.query("UPDATE task_scheduler_tasks SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE jira_key = $1 AND run = 1", [abandoned.jiraKey]);
      await controls.activateHold({ scope: 'project', projectKey: 'BR' + suffix, holdType: 'pause-intake', actor: 'fixture' });
      await Promise.all([tick(4), tick(5)]);
      const adopted = await store.readTask(abandoned);
      assert.equal(adopted.executionId, accepted.firstExecutionRunId);
      assert.equal(adopted.leaseToken, abandonedLease.leaseToken);
      const adoptedEvents = await store.events(abandoned);
      assert.equal(adoptedEvents.filter(row => row.event === 'leased').length, 1);
      assert.equal(adoptedEvents.filter(row => row.event === 'started').length, 1);
      assert.equal((await controls.effectiveControlForProject('BR' + suffix)).intakeOpen, false);

      // Exercise the actual scheduled stuck-work activity as well as its registration.
      const scanned = await temporal.workflow.execute('stuckWorkTickWorkflow', {
        workflowId: 'fixture-bg-stuck-' + suffix, taskQueue: 'maintenance', workflowExecutionTimeout: '30 seconds',
      });
      assert.ok(Number.isInteger(scanned.workflowsChecked));
      console.log('background-ticks-ok');
    } finally {
      try {
        const ongoing = await temporal.workflow.getHandle(workflowId).describe();
        if (ongoing.status.name === 'RUNNING') await temporal.workflow.getHandle(workflowId).cancel();
      } catch { /* no execution on a failed setup */ }
      await temporal.workflow.getHandle(abandonedWorkflowId).terminate('synthetic background test cleanup').catch(() => undefined);
      await store.finish(abandoned, 'cancelled', 'background test cleanup').catch(() => undefined);
      await controls.liftHold({ scope: 'project', projectKey: 'BR' + suffix, actor: 'fixture', reason: 'cleanup' }).catch(() => undefined);
      await scheduler.unpause('fixture cleanup').catch(() => undefined);
      await store.finish(open, 'cancelled', 'background test cleanup').catch(() => undefined);
      await store.finish(held, 'cancelled', 'background test cleanup').catch(() => undefined);
      await controls.liftHold({ scope: 'project', projectKey: heldProject, actor: 'fixture', reason: 'cleanup' }).catch(() => undefined);
      await Promise.all([pool.end(), connection.close()]);
    }
  `);
  assert.match(output, /background-ticks-ok/);
});

test('real Temporal/PG recovery attaches and delivers the kill-switch cancellation for an accepted unacknowledged start', () => {
  const output = maintenanceNode(`
    import assert from 'node:assert/strict';
    import { randomInt, randomUUID } from 'node:crypto';
    import { Client, Connection, WorkflowNotFoundError } from '@temporalio/client';
    import { Pool } from 'pg';
    import { pgTaskSchedulerStore } from './dist/task-scheduler-store.js';
    import { pgCancellationStore } from './dist/cancellation-store.js';
    import { pgEmergencyControlsStore } from './dist/emergency-controls-store.js';
    import { TASK_SCHEDULER_SCHEDULE_ID } from './dist/background-schedules.js';
    const connection = await Connection.connect({ address: process.env.TEMPORAL_ADDRESS });
    const temporal = new Client({ connection });
    const pool = new Pool({ connectionString: 'postgresql://control_writer:local-control-writer@postgres:5432/erwin' });
    const store = pgTaskSchedulerStore(pool);
    const cancellations = pgCancellationStore(pool);
    const controls = pgEmergencyControlsStore(pool);
    const scheduler = temporal.schedule.getHandle(TASK_SCHEDULER_SCHEDULE_ID);
    const suffix = randomInt(100000, 999999);
    const keys = [];
    try {
      await scheduler.pause('fixture controls cancellation race');
      for (let i = 0; i < 100; i++) {
        if ((await scheduler.describe()).info.runningActions.length === 0) break;
        await new Promise(resolve => setTimeout(resolve, 100));
        if (i === 99) assert.fail('scheduled tick did not drain');
      }
      for (const alreadyStarted of [false, true]) {
        const projectKey = (alreadyStarted ? 'BC' : 'BD') + suffix;
        const key = { jiraKey: projectKey + '-1', run: 1 };
        const workflowId = 'lead/' + key.jiraKey + '/1';
        keys.push({ key, projectKey, workflowId });
        await store.enqueue({ ...key, projectKey, priority: 'highest', readyAt: new Date(0).toISOString(),
          payload: { dispatch: { type: 'simulated', input: { ...key,
            plan: { subtasks: [{ id: 'fixture', files: ['other/' + projectKey + '.ts'] }] } } } } });
        const lease = (await store.leaseEligible({ batchSize: 1 }))[0];
        assert.ok(lease, 'Expected fixture lease for ' + projectKey + '; scheduler state: '
          + JSON.stringify((await store.listTasks()).filter(row => row.status === 'leased' || row.status === 'running')
            .map(row => ({ jiraKey: row.jiraKey, status: row.status }))));
        assert.equal(lease.jiraKey, key.jiraKey);
        await cancellations.registerLeadDispatch({ ...key, workflowId });
        // Same durable evidence as kill-switch when dispatch intent exists,
        // but Temporal does not yet describe the in-flight start.
        await assert.rejects(() => temporal.workflow.getHandle(workflowId).describe(), WorkflowNotFoundError);
        await controls.activateHold({ scope: 'project', projectKey, holdType: 'emergency-stop', actor: 'fixture' });
        const placeholder = randomUUID();
        await cancellations.requestCancellation({ ...key, workflowId, executionId: placeholder,
          scope: 'kill-switch', actor: 'fixture', reason: 'kill switch during start acknowledgement race' });
        const accepted = await temporal.workflow.start('lead', {
          workflowId, taskQueue: 'fixture-unpolled-cancel-' + suffix,
          args: [{ ...key, schedulerCapacity: { leaseToken: lease.leaseToken } }],
          memo: { schedulerLeaseToken: lease.leaseToken },
        });
        if (alreadyStarted) await store.markStarted(key, lease.leaseToken, accepted.firstExecutionRunId);
        else await pool.query("UPDATE task_scheduler_tasks SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE jira_key = $1 AND run = 1", [key.jiraKey]);
        await temporal.workflow.execute('taskSchedulerTickWorkflow', {
          workflowId: 'fixture-bg-cancel-' + projectKey, taskQueue: 'maintenance', workflowExecutionTimeout: '30 seconds',
        });
        const record = await cancellations.readCancellation(key);
        assert.equal(record.scope, 'kill-switch');
        assert.equal(record.executionId, accepted.firstExecutionRunId, 'placeholder must be replaced with exact accepted execution');
        const history = await temporal.workflow.getHandle(workflowId, accepted.firstExecutionRunId).fetchHistory();
        assert.ok(history.events.some(event => event.workflowExecutionCancelRequestedEventAttributes
          || event.workflowExecutionCanceledEventAttributes), 'actual Temporal history must record cancellation');
        const task = await store.readTask(key);
        assert.equal(task.leaseToken, lease.leaseToken);
        assert.equal(task.executionId, accepted.firstExecutionRunId);
        assert.equal((await store.events(key)).filter(row => row.event === 'leased').length, 1);
        assert.equal((await store.events(key)).filter(row => row.event === 'started').length, 1);
        assert.equal((await controls.effectiveControlForProject(projectKey)).intakeOpen, false);
        // This intentionally unpolled synthetic workflow cannot perform its
        // normal cleanup. Release only its fixture reservation before the
        // next case, which shares the CI scheduler's finite global capacity.
        const exactHandle = temporal.workflow.getHandle(workflowId, accepted.firstExecutionRunId);
        if (['RUNNING', 'PAUSED'].includes((await exactHandle.describe()).status.name)) {
          await exactHandle.terminate('synthetic cancellation race case complete').catch(error => {
            if (!(error instanceof WorkflowNotFoundError)) throw error;
          });
        }
        await store.finish(key, 'cancelled', 'fixture cleanup after observed cancellation');
        assert.equal((await store.events(key)).filter(row => row.event === 'capacity-released').length, 1);
      }
      console.log('exact-cancellation-recovered');
    } finally {
      for (const { key, projectKey, workflowId } of keys) {
        await temporal.workflow.getHandle(workflowId).terminate('synthetic cancellation race cleanup').catch(() => undefined);
        await store.finish(key, 'cancelled', 'fixture cleanup').catch(() => undefined);
        await controls.liftHold({ scope: 'project', projectKey, actor: 'fixture', reason: 'cleanup' }).catch(() => undefined);
      }
      await scheduler.unpause('fixture cleanup').catch(() => undefined);
      await Promise.all([pool.end(), connection.close()]);
    }
  `);
  assert.match(output, /exact-cancellation-recovered/);
});

test('actual maintenance worker restart retains both schedule definitions and operator pause', () => {
  const script = (action, after = '') => `
    import assert from 'node:assert/strict';
    import { Client, Connection } from '@temporalio/client';
    import { TASK_SCHEDULER_SCHEDULE_ID, STUCK_WORK_SCHEDULE_ID } from './dist/background-schedules.js';
    const connection = await Connection.connect({ address: process.env.TEMPORAL_ADDRESS });
    const temporal = new Client({ connection });
    try {
      for (const id of [TASK_SCHEDULER_SCHEDULE_ID, STUCK_WORK_SCHEDULE_ID]) {
        const handle = temporal.schedule.getHandle(id);
        ${action}
      }
      ${after}
    } finally { await connection.close(); }
  `;
  try {
    const before = maintenanceNode(script("await handle.pause('fixture restart'); console.log(id + ':' + (await handle.describe()).info.createdAt.toISOString());"));
    compose('restart', 'maintenance-worker');
    const after = maintenanceNode(script("assert.equal((await handle.describe()).state.paused, true); console.log(id + ':' + (await handle.describe()).info.createdAt.toISOString());",
      "await temporal.workflow.execute('stuckWorkTickWorkflow', { workflowId: 'fixture-restart-' + Date.now(), taskQueue: 'maintenance', workflowExecutionTimeout: '30 seconds' });"));
    assert.equal(after.trim(), before.trim());
  } finally {
    maintenanceNode(script("await handle.unpause('fixture cleanup');"));
  }
});

test('real PostgreSQL reserves one event across replica pools and recovers durable failed delivery after restart', () => {
  const output = maintenanceNode(`
    import assert from 'node:assert/strict';
    import { randomInt, randomUUID } from 'node:crypto';
    import { Pool } from 'pg';
    import { pgStuckWorkStore } from './dist/stuck-work-store.js';
    import { createStuckWorkMonitor, deliverStuckWorkAlert, STUCK_WORK_NOTIFICATION_KIND } from './dist/stuck-work-monitor.js';
    import { defaultStuckWorkConfig } from './dist/stuck-work.js';
    import { NotificationRejected } from './dist/background-notifications.js';
    const maintenanceUrl = 'postgresql://maintenance_writer:local-maintenance-writer@postgres:5432/erwin';
    const controlUrl = 'postgresql://control_writer:local-control-writer@postgres:5432/erwin';
    let a = new Pool({ connectionString: maintenanceUrl });
    const b = new Pool({ connectionString: controlUrl });
    const jiraKey = 'NOTIF-' + randomInt(100000,999999);
    const scopeKey = jiraKey + '/1';
    const now = new Date();
    const observation = { jiraKey, run: 1, workflowId: 'lead/' + jiraKey + '/1', executionId: randomUUID(), step: 'implement',
      activityId: 'test-act', activityType: 'implementNativeChange', waitKind: 'none',
      activityStartedAt: new Date(now.getTime() - 600_000), lastHeartbeatAt: new Date(now.getTime() - 600_000) };
    const storeB = pgStuckWorkStore(b);
    const visible = [];
    const notifier = { async notifyStuckWork(alert) {
      const rows = await storeB.notifications.list(STUCK_WORK_NOTIFICATION_KIND, scopeKey);
      assert.ok(rows.some(row => row.notificationId === alert.notificationId && row.state === 'delivering'),
        'reservation and claim must already be committed in a different connection');
      visible.push(alert.notificationId);
    } };
    const monitor = (store, delivery = notifier) => createStuckWorkMonitor({ store, config: defaultStuckWorkConfig,
      supervisor: 'U123456', notifier: delivery, now: () => now.getTime() });
    try {
      const storeA = pgStuckWorkStore(a);
      const results = await Promise.all([monitor(storeA).evaluateObservation(observation), monitor(storeB).evaluateObservation(observation)]);
      assert.equal(results.filter(row => row.alertSent).length, 1);
      assert.equal(visible.length, 1);
      assert.equal((await storeB.listByRun({ jiraKey, run: 1 }))[0].alertCount, 1);
      assert.equal((await storeB.notifications.list(STUCK_WORK_NOTIFICATION_KIND, scopeKey))[0].state, 'delivered');

      // Definite rejection does not lose the event. A new connection retries the
      // SAME reference while another replica contests the claim.
      const failedObservation = { ...observation, activityId: 'test-act-retry' };
      const failures = [];
      const failing = { async notifyStuckWork(alert) {
        failures.push(alert.notificationId);
        throw new NotificationRejected('fixture rejected before delivery');
      } };
      assert.equal((await monitor(storeA, failing).evaluateObservation(failedObservation)).alertSent, false);
      const retryId = failures[0];
      assert.equal((await storeB.notifications.list(STUCK_WORK_NOTIFICATION_KIND, scopeKey)).find(row => row.notificationId === retryId).state, 'pending');
      await a.end();
      a = new Pool({ connectionString: maintenanceUrl });
      const restarted = pgStuckWorkStore(a);
      await b.query("UPDATE background_notifications SET available_at = clock_timestamp() - interval '1 second' WHERE notification_id = $1", [retryId]);
      const deliveries = await Promise.all([deliverStuckWorkAlert(restarted, notifier, retryId), deliverStuckWorkAlert(storeB, notifier, retryId)]);
      assert.equal(deliveries.filter(status => status === 'delivered').length, 1);
      assert.equal(visible.filter(id => id === retryId).length, 1);

      // Recovery racing a definitive failure must not restore that message to
      // pending. Exercise the production SQL state transition across pools.
      const racedObservation = { ...observation, activityId: 'test-act-recovery-race' };
      let releaseDelivery;
      let notifyStarted;
      const startedDelivery = new Promise(resolve => { notifyStarted = resolve; });
      const finishDelivery = new Promise(resolve => { releaseDelivery = resolve; });
      const race = monitor(restarted, { async notifyStuckWork(alert) {
        notifyStarted(alert.notificationId);
        await finishDelivery;
        throw new NotificationRejected('fixture rejection after recovery');
      } }).evaluateObservation(racedObservation);
      const racedId = await Promise.race([startedDelivery, race.then(() => { throw new Error('reservation failed before delivery'); })]);
      try { await monitor(storeB).evaluateObservation({ ...racedObservation, waitKind: 'awaiting-human' }); }
      finally { releaseDelivery(); }
      assert.equal((await race).alertSent, false);
      assert.equal((await storeB.notifications.list(STUCK_WORK_NOTIFICATION_KIND, scopeKey)).find(row => row.notificationId === racedId).state, 'cancelled');

      // A hard crash after claim: no retry once a claim could have been sent.
      const pendingRef = await restarted.notifications.reserve({
        eventKey: 'fixture-interrupted:' + jiraKey, kind: STUCK_WORK_NOTIFICATION_KIND,
        scopeKey, payload: { supervisor: 'U123456', incident: { ...observation, reason: 'delayed-heartbeat', alertCount: 1 } },
      });
      assert.ok(await restarted.notifications.claim(STUCK_WORK_NOTIFICATION_KIND, new Date(), pendingRef));
      await a.end();
      a = new Pool({ connectionString: maintenanceUrl });
      const recovered = pgStuckWorkStore(a);
      await b.query("UPDATE background_notifications SET claimed_until = clock_timestamp() - interval '1 second' WHERE notification_id = $1", [pendingRef]);
      await recovered.notifications.expireClaims(STUCK_WORK_NOTIFICATION_KIND, new Date());
      assert.equal(await deliverStuckWorkAlert(recovered, notifier, pendingRef), 'none');
      assert.equal((await storeB.notifications.list(STUCK_WORK_NOTIFICATION_KIND, scopeKey)).find(row => row.notificationId === pendingRef).state, 'uncertain');
      assert.equal(await recovered.notifications.reconcile({ kind: STUCK_WORK_NOTIFICATION_KIND, scopeKey: 'OTHER-1/1',
        notificationId: pendingRef, delivered: true, actor: 'fixture', reason: 'wrong scope' }), false);
      assert.equal(await recovered.notifications.reconcile({ kind: STUCK_WORK_NOTIFICATION_KIND, scopeKey,
        notificationId: pendingRef, delivered: true, actor: 'fixture', reason: 'verified visible message' }), true);
      const reconciled = (await storeB.notifications.list(STUCK_WORK_NOTIFICATION_KIND, scopeKey)).find(row => row.notificationId === pendingRef);
      assert.equal(reconciled.state, 'delivered');
      assert.equal(reconciled.reconciledBy, 'fixture');
      assert.equal(visible.filter(id => id === retryId).length, 1);
      // Reconcile a real incident-bound ambiguous notification through the
      // authenticated API, never trusting a caller-provided actor.
      let uncertainId;
      const ambiguous = await monitor(recovered, { async notifyStuckWork(alert) {
        uncertainId = alert.notificationId;
        throw new Error('lost acknowledgement after a synthetic accepted message');
      } }).evaluateObservation({ ...observation, activityId: 'test-act-ambiguous' });
      assert.equal(ambiguous.alertSent, false);
      assert.equal((await recovered.notifications.list(STUCK_WORK_NOTIFICATION_KIND, scopeKey)).find(row => row.notificationId === uncertainId).state, 'uncertain');
      const reconcilePath = (key) => 'http://api:3000/runs/' + key + '/1/stuck-work/notifications/' + uncertainId + '/reconcile';
      const reconcileRequest = key => fetch(reconcilePath(key), { method: 'POST',
        headers: { authorization: 'Bearer local-erwin-service-token', 'content-type': 'application/json' },
        body: JSON.stringify({ delivered: true, reason: 'fixture verified exact reference' }),
      });
      assert.equal((await reconcileRequest('OTHER-1')).status, 409);
      const reconciledResponse = await reconcileRequest(jiraKey);
      assert.equal(reconciledResponse.status, 200);
      assert.equal((await reconciledResponse.json()).state, 'delivered');
      const apiReconciled = (await recovered.notifications.list(STUCK_WORK_NOTIFICATION_KIND, scopeKey)).find(row => row.notificationId === uncertainId);
      assert.match(apiReconciled.reconciledBy, /^service:/);
      // Verify the real authenticated read surface exposes state, not payload.
      const response = await fetch('http://api:3000/runs/' + jiraKey + '/1/stuck-work', {
        headers: { authorization: 'Bearer local-erwin-service-token' },
      });
      assert.equal(response.status, 200);
      const history = await response.json();
      assert.ok(history.notifications.some(row => row.notificationId === pendingRef && row.state === 'delivered'));
      assert.ok(history.notifications.every(row => !('payload' in row)));
      console.log('durable-notifications-ok');
    } finally { await Promise.all([a.end(), b.end()]); }
  `);
  assert.match(output, /durable-notifications-ok/);
});
