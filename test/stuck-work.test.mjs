import './fixtures/test-auth-preload.mjs';
import { withMemoryNotifications } from './fixtures/memory-background-notifications.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function baseObservation(overrides = {}) {
  return {
    jiraKey: 'ERW-44',
    run: 1,
    workflowId: 'lead/ERW-44/1',
    executionId: 'exec-44-1',
    step: 'implement',
    activityId: 'act-implement-1',
    activityType: 'implementNativeChange',
    waitKind: 'none',
    activityStartedAt: new Date(0).toISOString(),
    lastHeartbeatAt: new Date(0).toISOString(),
    heartbeatTimeoutMs: 10 * MINUTE,
    heartbeatTimedOut: false,
    ...overrides,
  };
}

function memoryStore() {
  const incidents = [];
  let seq = 0;
  return withMemoryNotifications({
    incidents,
    async findActiveIncident(key) {
      return incidents.find((item) =>
        item.status === 'alerting'
        && item.jiraKey === key.jiraKey
        && item.run === key.run
        && item.workflowId === key.workflowId
        && item.executionId === key.executionId
        && item.step === key.step
        && item.activityId === key.activityId) ?? null;
    },
    async openOrUpdateAlertingIncident(input) {
      const existing = await this.findActiveIncident(input);
      if (existing) {
        Object.assign(existing, {
          reason: input.reason,
          lastHeartbeatAt: input.lastHeartbeatAt,
          heartbeatAgeMs: input.heartbeatAgeMs,
          elapsedMs: input.elapsedMs,
          lastEvaluatedAt: input.evaluatedAt,
          lastAlertedAt: input.alertedAt,
          alertCount: existing.alertCount + 1,
          diagnosticLinks: input.diagnosticLinks,
          detail: input.detail,
          updatedAt: input.evaluatedAt,
        });
        return { ...existing };
      }
      seq += 1;
      const created = {
        incidentId: `inc-${seq}`,
        jiraKey: input.jiraKey,
        run: input.run,
        workflowId: input.workflowId,
        executionId: input.executionId,
        step: input.step,
        activityId: input.activityId,
        activityType: input.activityType,
        status: 'alerting',
        reason: input.reason,
        lastHeartbeatAt: input.lastHeartbeatAt,
        activityStartedAt: input.activityStartedAt,
        heartbeatAgeMs: input.heartbeatAgeMs,
        elapsedMs: input.elapsedMs,
        firstDetectedAt: input.evaluatedAt,
        lastEvaluatedAt: input.evaluatedAt,
        lastAlertedAt: input.alertedAt,
        alertCount: 1,
        suppressedCount: 0,
        recoveredAt: null,
        recoveryDetail: null,
        diagnosticLinks: input.diagnosticLinks,
        detail: input.detail,
        createdAt: input.evaluatedAt,
        updatedAt: input.evaluatedAt,
      };
      incidents.push(created);
      return { ...created };
    },
    async incrementSuppressed(incidentId, evaluatedAt, heartbeatAgeMs, elapsedMs) {
      const item = incidents.find((candidate) => candidate.incidentId === incidentId);
      if (!item) throw new Error(`Incident ${incidentId} not found`);
      item.suppressedCount += 1;
      item.lastEvaluatedAt = evaluatedAt;
      item.heartbeatAgeMs = heartbeatAgeMs;
      item.elapsedMs = elapsedMs;
      item.updatedAt = evaluatedAt;
      return { ...item };
    },
    async markRecovered(incidentId, recoveredAt, recoveryDetail) {
      const item = incidents.find((candidate) => candidate.incidentId === incidentId);
      if (!item) throw new Error(`Incident ${incidentId} not found`);
      item.status = 'recovered';
      item.recoveredAt = recoveredAt;
      item.recoveryDetail = recoveryDetail;
      item.lastEvaluatedAt = recoveredAt;
      item.updatedAt = recoveredAt;
      return { ...item };
    },
    async listByRun({ jiraKey, run }) {
      return incidents.filter((item) => item.jiraKey === jiraKey && item.run === run).map((item) => ({ ...item }));
    },
    async listActive(limit = 50, offset = 0) {
      return incidents.filter((item) => item.status === 'alerting').slice(offset, offset + limit).map((item) => ({ ...item }));
    },
    async listRecent(limit = 50, offset = 0) {
      return incidents.slice(offset, offset + limit).map((item) => ({ ...item }));
    },
  });
}

test('stuckWorkConfigFromEnv uses documented defaults, accepts valid overrides, and rejects invalid values', () => {
  const { defaultStuckWorkConfig, stuckWorkConfigFromEnv } = require('../dist/stuck-work');
  assert.equal(defaultStuckWorkConfig.heartbeatStallThresholdMs, 5 * MINUTE);
  assert.equal(defaultStuckWorkConfig.stepElapsedThresholdMs, 30 * MINUTE);
  assert.equal(defaultStuckWorkConfig.repeatSuppressionMs, 30 * MINUTE);
  assert.equal(defaultStuckWorkConfig.checkIntervalMs, MINUTE);

  const custom = stuckWorkConfigFromEnv({
    STUCK_WORK_HEARTBEAT_THRESHOLD_MS: '120000',
    STUCK_WORK_ELAPSED_THRESHOLD_MS: '900000',
    STUCK_WORK_REPEAT_SUPPRESSION_MS: '600000',
    STUCK_WORK_CHECK_INTERVAL_MS: '30000',
    PC_ERWIN_PUBLIC_API_URL: 'http://127.0.0.1:3000',
    TEMPORAL_UI_URL: 'http://127.0.0.1:8233',
    JIRA_BASE_URL: 'https://example.atlassian.net',
  });
  assert.equal(custom.heartbeatStallThresholdMs, 120_000);
  assert.equal(custom.stepElapsedThresholdMs, 900_000);
  assert.equal(custom.repeatSuppressionMs, 600_000);
  assert.equal(custom.checkIntervalMs, 30_000);
  assert.equal(custom.publicApiBaseUrl, 'http://127.0.0.1:3000');
  assert.equal(custom.temporalUiBaseUrl, 'http://127.0.0.1:8233');
  assert.equal(custom.jiraBaseUrl, 'https://example.atlassian.net');

  assert.throws(() => stuckWorkConfigFromEnv({ STUCK_WORK_HEARTBEAT_THRESHOLD_MS: '0' }), /STUCK_WORK_HEARTBEAT_THRESHOLD_MS/);
  assert.throws(() => stuckWorkConfigFromEnv({ STUCK_WORK_ELAPSED_THRESHOLD_MS: '-5' }), /STUCK_WORK_ELAPSED_THRESHOLD_MS/);
  assert.throws(() => stuckWorkConfigFromEnv({ STUCK_WORK_REPEAT_SUPPRESSION_MS: 'abc' }), /STUCK_WORK_REPEAT_SUPPRESSION_MS/);
  assert.throws(() => stuckWorkConfigFromEnv({ TEMPORAL_UI_URL: 'https://user:pass@temporal.example.com' }), /TEMPORAL_UI_URL/);
});

test('evaluateWorkHealth distinguishes healthy work, delayed heartbeats, timeouts, and deliberate human or quota waits', () => {
  const { defaultStuckWorkConfig, evaluateWorkHealth } = require('../dist/stuck-work');

  const healthy = evaluateWorkHealth(
    baseObservation({ lastHeartbeatAt: new Date(4 * MINUTE).toISOString() }),
    defaultStuckWorkConfig,
    5 * MINUTE,
  );
  assert.equal(healthy.state, 'healthy');
  assert.equal(healthy.heartbeatAgeMs, MINUTE);

  const delayed = evaluateWorkHealth(
    baseObservation({ lastHeartbeatAt: new Date(0).toISOString() }),
    defaultStuckWorkConfig,
    5 * MINUTE,
  );
  assert.equal(delayed.state, 'stuck');
  assert.equal(delayed.reason, 'delayed-heartbeat');
  assert.equal(delayed.heartbeatAgeMs, 5 * MINUTE);

  const noHeartbeatYet = evaluateWorkHealth(
    baseObservation({ lastHeartbeatAt: null, activityStartedAt: new Date(0).toISOString() }),
    defaultStuckWorkConfig,
    6 * MINUTE,
  );
  assert.equal(noHeartbeatYet.state, 'stuck');
  assert.equal(noHeartbeatYet.reason, 'delayed-heartbeat');
  assert.equal(noHeartbeatYet.heartbeatAgeMs, 6 * MINUTE);

  const hbTimeoutByFlag = evaluateWorkHealth(
    baseObservation({ heartbeatTimedOut: true, lastHeartbeatAt: new Date(0).toISOString() }),
    defaultStuckWorkConfig,
    11 * MINUTE,
  );
  assert.equal(hbTimeoutByFlag.state, 'stuck');
  assert.equal(hbTimeoutByFlag.reason, 'heartbeat-timeout');

  const hbTimeoutByDuration = evaluateWorkHealth(
    baseObservation({ heartbeatTimeoutMs: 8 * MINUTE, lastHeartbeatAt: new Date(0).toISOString() }),
    defaultStuckWorkConfig,
    8 * MINUTE,
  );
  assert.equal(hbTimeoutByDuration.state, 'stuck');
  assert.equal(hbTimeoutByDuration.reason, 'heartbeat-timeout');

  const elapsedTimeout = evaluateWorkHealth(
    baseObservation({ lastHeartbeatAt: new Date(29 * MINUTE).toISOString() }),
    defaultStuckWorkConfig,
    30 * MINUTE,
  );
  assert.equal(elapsedTimeout.state, 'stuck');
  assert.equal(elapsedTimeout.reason, 'elapsed-timeout');
  assert.equal(elapsedTimeout.elapsedMs, 30 * MINUTE);

  const humanWait = evaluateWorkHealth(
    baseObservation({
      waitKind: 'awaiting-human',
      waitReason: 'Awaiting supervisor PR approval',
      lastHeartbeatAt: new Date(0).toISOString(),
    }),
    defaultStuckWorkConfig,
    3 * DAY,
  );
  assert.equal(humanWait.state, 'deliberate-wait');
  assert.equal(humanWait.waitKind, 'awaiting-human');

  const quotaWait = evaluateWorkHealth(
    baseObservation({
      waitKind: 'waiting-quota',
      waitReason: 'Waiting for 5-hour provider quota reset',
      lastHeartbeatAt: new Date(0).toISOString(),
    }),
    defaultStuckWorkConfig,
    5 * HOUR,
  );
  assert.equal(quotaWait.state, 'deliberate-wait');
  assert.equal(quotaWait.waitKind, 'waiting-quota');

  const terminal = evaluateWorkHealth(
    baseObservation({ waitKind: 'terminal' }),
    defaultStuckWorkConfig,
    5 * HOUR,
  );
  assert.equal(terminal.state, 'terminal');
});

test('monitor handles delayed heartbeat alert, repeat suppression, timeout escalation, recovery, and re-stall', async () => {
  const { defaultStuckWorkConfig } = require('../dist/stuck-work');
  const { createStuckWorkMonitor } = require('../dist/stuck-work-monitor');

  let clock = 0;
  const store = memoryStore();
  const sent = [];
  const monitor = createStuckWorkMonitor({
    store,
    config: {
      ...defaultStuckWorkConfig,
      publicApiBaseUrl: 'http://127.0.0.1:3000',
      temporalUiBaseUrl: 'http://127.0.0.1:8233',
    },
    supervisor: 'U123456',
    now: () => clock,
    notifier: {
      async notifyStuckWork(payload) {
        sent.push(payload);
      },
    },
  });

  // 1. Healthy at t = 2 min -> noop
  clock = 2 * MINUTE;
  const r1 = await monitor.evaluateObservation(baseObservation({ lastHeartbeatAt: new Date(MINUTE).toISOString() }));
  assert.equal(r1.action, 'noop');
  assert.equal(r1.alertSent, false);
  assert.equal(sent.length, 0);

  // 2. Delayed heartbeat at t = 6 min -> alerts once
  clock = 6 * MINUTE;
  const r2 = await monitor.evaluateObservation(baseObservation({ lastHeartbeatAt: new Date(MINUTE).toISOString() }));
  assert.equal(r2.action, 'alert');
  assert.equal(r2.alertSent, true);
  assert.equal(r2.incident.reason, 'delayed-heartbeat');
  assert.equal(r2.incident.alertCount, 1);
  assert.equal(sent.length, 1);

  // 3. Still delayed at t = 8 min (inside 30-min suppression window) -> suppressed
  clock = 8 * MINUTE;
  const r3 = await monitor.evaluateObservation(baseObservation({ lastHeartbeatAt: new Date(MINUTE).toISOString() }));
  assert.equal(r3.action, 'suppress');
  assert.equal(r3.alertSent, false);
  assert.equal(r3.incident.alertCount, 1);
  assert.equal(r3.incident.suppressedCount, 1);
  assert.equal(sent.length, 1);

  // 4. Escalates to heartbeat-timeout at t = 12 min (still inside suppression window) -> alerts immediately!
  clock = 12 * MINUTE;
  const r4 = await monitor.evaluateObservation(baseObservation({
    lastHeartbeatAt: new Date(MINUTE).toISOString(),
    heartbeatTimeoutMs: 10 * MINUTE,
    heartbeatTimedOut: true,
  }));
  assert.equal(r4.action, 'alert');
  assert.equal(r4.alertSent, true);
  assert.equal(r4.incident.reason, 'heartbeat-timeout');
  assert.equal(r4.incident.alertCount, 2);
  assert.equal(sent.length, 2);

  // 5. Identical heartbeat-timeout at t = 20 min -> suppressed
  clock = 20 * MINUTE;
  const r5 = await monitor.evaluateObservation(baseObservation({
    lastHeartbeatAt: new Date(MINUTE).toISOString(),
    heartbeatTimeoutMs: 10 * MINUTE,
    heartbeatTimedOut: true,
  }));
  assert.equal(r5.action, 'suppress');
  assert.equal(r5.alertSent, false);
  assert.equal(r5.incident.suppressedCount, 2);
  assert.equal(sent.length, 2);

  // 6. Still timed out after 30-min suppression window expires (t = 43 min) -> sends repeat alert
  clock = 43 * MINUTE;
  const r6 = await monitor.evaluateObservation(baseObservation({
    lastHeartbeatAt: new Date(MINUTE).toISOString(),
    heartbeatTimeoutMs: 10 * MINUTE,
    heartbeatTimedOut: true,
  }));
  assert.equal(r6.action, 'alert');
  assert.equal(r6.alertSent, true);
  assert.equal(r6.incident.alertCount, 3);
  assert.equal(sent.length, 3);

  // 7. Fresh heartbeat arrives at t = 44 min (with activity restarted) -> recovers!
  clock = 44 * MINUTE;
  const r7 = await monitor.evaluateObservation(baseObservation({
    activityStartedAt: new Date(43 * MINUTE).toISOString(),
    lastHeartbeatAt: new Date(44 * MINUTE).toISOString(),
    heartbeatTimedOut: false,
  }));
  assert.equal(r7.action, 'recover');
  assert.equal(r7.alertSent, false);
  assert.equal(r7.incident.status, 'recovered');
  assert.equal(r7.incident.recoveredAt, new Date(44 * MINUTE).toISOString());

  // 8. Stalls again at t = 50 min -> opens a new incident and alerts immediately
  clock = 50 * MINUTE;
  const r8 = await monitor.evaluateObservation(baseObservation({
    activityStartedAt: new Date(43 * MINUTE).toISOString(),
    lastHeartbeatAt: new Date(44 * MINUTE).toISOString(),
    heartbeatTimedOut: false,
  }));
  assert.equal(r8.action, 'alert');
  assert.equal(r8.alertSent, true);
  assert.notEqual(r8.incident.incidentId, r7.incident.incidentId);
  assert.equal(r8.incident.alertCount, 1);
  assert.equal(sent.length, 4);
});

test('definite rejection reserves one durable alert and retry delivers the same reference', async () => {
  const { defaultStuckWorkConfig } = require('../dist/stuck-work');
  const { createStuckWorkMonitor, recoverStuckWorkNotifications } = require('../dist/stuck-work-monitor');
  const { NotificationRejected } = require('../dist/background-notifications');
  const store = memoryStore();
  const attempts = [];
  const notifier = { async notifyStuckWork(input) {
    attempts.push(input.notificationId);
    if (attempts.length === 1) throw new NotificationRejected('n8n rejected');
  } };
  const monitor = createStuckWorkMonitor({
    store, config: defaultStuckWorkConfig, supervisor: 'U123456', now: () => 6 * MINUTE, notifier,
  });
  const first = await monitor.evaluateObservation(baseObservation());
  assert.equal(first.alertSent, false);
  assert.equal(store.incidents.length, 1);
  assert.equal(store.notifications.messages[0].state, 'pending');
  store.notifications.messages[0].availableAt = 0;
  assert.equal(await recoverStuckWorkNotifications(store, notifier), 1);
  assert.equal(store.notifications.messages[0].state, 'delivered');
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
  assert.equal(store.incidents[0].alertCount, 1);
});

test('ambiguous delivery remains uncertain and is not blindly resent after restart', async () => {
  const { defaultStuckWorkConfig } = require('../dist/stuck-work');
  const { createStuckWorkMonitor, recoverStuckWorkNotifications } = require('../dist/stuck-work-monitor');
  const store = memoryStore();
  let visible = 0;
  const notifier = { async notifyStuckWork() { visible++; throw new Error('response lost after send'); } };
  const monitor = createStuckWorkMonitor({ store, config: defaultStuckWorkConfig,
    supervisor: 'U123456', now: () => 6 * MINUTE, notifier });
  assert.equal((await monitor.evaluateObservation(baseObservation())).alertSent, false);
  assert.equal(store.notifications.messages[0].state, 'uncertain');
  assert.equal(await recoverStuckWorkNotifications(store, notifier), 0);
  assert.equal(visible, 1);
});

test('Slack alert payload includes Task, workflow, step, reason, and validated diagnostic links', async () => {
  const { buildDiagnosticLinks, buildStuckWorkSlackPayload, defaultStuckWorkConfig } = require('../dist/stuck-work');
  const { createStuckWorkSlackNotifier } = require('../dist/stuck-work-monitor');

  const config = {
    ...defaultStuckWorkConfig,
    publicApiBaseUrl: 'http://127.0.0.1:3000',
    temporalUiBaseUrl: 'http://127.0.0.1:8233',
    jiraBaseUrl: 'https://example.atlassian.net',
  };
  const obs = baseObservation();
  const links = buildDiagnosticLinks(obs, config);
  assert.equal(links.taskUrl, 'http://127.0.0.1:3000/api/dashboard/tasks/ERW-44/1');
  assert.equal(links.workflowUrl, 'http://127.0.0.1:8233/namespaces/default/workflows/lead%2FERW-44%2F1/exec-44-1');
  assert.equal(links.eventsUrl, 'http://127.0.0.1:3000/simulated-runs/ERW-44/1/events');
  assert.equal(links.stuckWorkUrl, 'http://127.0.0.1:3000/runs/ERW-44/1/stuck-work');
  assert.equal(links.jiraUrl, 'https://example.atlassian.net/browse/ERW-44');

  const payload = buildStuckWorkSlackPayload({
    jiraKey: 'ERW-44',
    run: 1,
    workflowId: 'lead/ERW-44/1',
    executionId: 'exec-44-1',
    step: 'implement',
    activityId: 'act-implement-1',
    activityType: 'implementNativeChange',
    reason: 'delayed-heartbeat',
    heartbeatAgeMs: 6 * MINUTE,
    elapsedMs: 12 * MINUTE,
    alertCount: 1,
    diagnosticLinks: links,
    detail: 'No heartbeat for 6m on implement (implementNativeChange)',
  }, 'U123456');

  assert.equal(payload.recipient, 'U123456');
  assert.equal(payload.message.mrkdwn, false);
  assert.equal(payload.message.unfurl_links, false);
  assert.match(payload.message.text, /ERW-44 Run 1/);
  assert.match(payload.message.text, /lead\/ERW-44\/1/);
  assert.match(payload.message.text, /delayed-heartbeat/);
  assert.match(payload.message.text, /http:\/\/127\.0\.0\.1:3000\/api\/dashboard\/tasks\/ERW-44\/1/);
  assert.match(payload.message.text, /http:\/\/127\.0\.0\.1:8233\/namespaces\/default\/workflows\/lead%2FERW-44%2F1\/exec-44-1/);

  const calls = [];
  const notifier = createStuckWorkSlackNotifier(
    { url: 'http://127.0.0.1:5678/webhook/slack-decision-delivery', token: 'tok-44' },
    async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200 };
    },
  );
  await notifier.notifyStuckWork({
    incident: {
      jiraKey: 'ERW-44',
      run: 1,
      workflowId: 'lead/ERW-44/1',
      executionId: 'exec-44-1',
      step: 'implement',
      activityId: 'act-implement-1',
      activityType: 'implementNativeChange',
      reason: 'delayed-heartbeat',
      heartbeatAgeMs: 6 * MINUTE,
      elapsedMs: 12 * MINUTE,
      alertCount: 1,
      diagnosticLinks: links,
      detail: 'No heartbeat for 6m',
    },
    supervisor: 'U123456',
    notificationId: 'fixture-alert-reference',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers.authorization, 'Bearer tok-44');
  assert.match(JSON.parse(calls[0].init.body).message.text, /Alert reference: fixture-alert-reference/);
  assert.ok(JSON.parse(calls[0].init.body).message.blocks.some(block => block.type === 'context'
    && block.elements.some(element => element.text.includes('fixture-alert-reference'))));
});

test('human reminders stay on their own 24h and 7d schedule while stuck-work checks never alert during human waits', async () => {
  const { createDecisionGate, waitForDecision } = require('../dist/human-decision');
  const { defaultStuckWorkConfig } = require('../dist/stuck-work');
  const { createStuckWorkMonitor } = require('../dist/stuck-work-monitor');

  let clock = 0;
  const identity = { jiraKey: 'ERW-44', run: 2, workflowId: 'lead/ERW-44/2', executionId: 'exec-44-2' };
  const request = {
    gate: 'human-approval',
    revision: 'rev-1',
    reason: 'Review PR #44',
    evidenceUrl: 'https://example.com/pr/44',
    actions: ['approve', 'reject'],
  };
  const gate = createDecisionGate(identity, request, 'U123456', () => clock);
  const humanReminders = [];
  const stuckAlerts = [];
  const store = memoryStore();
  const monitor = createStuckWorkMonitor({
    store,
    config: defaultStuckWorkConfig,
    supervisor: 'U123456',
    now: () => clock,
    notifier: {
      async notifyStuckWork(payload) {
        stuckAlerts.push(payload);
      },
    },
  });

  const outcome = await waitForDecision(gate, (reminder) => {
    humanReminders.push([reminder, clock]);
  }, async (timeout) => {
    // Run stuck-work evaluations mid-wait while human approval is pending
    const probeTimes = [clock + 10 * MINUTE, clock + 6 * HOUR];
    for (const probeAt of probeTimes) {
      if (probeAt < clock + timeout) {
        const saved = clock;
        clock = probeAt;
        const result = await monitor.evaluateObservation(baseObservation({
          jiraKey: identity.jiraKey,
          run: identity.run,
          workflowId: identity.workflowId,
          executionId: identity.executionId,
          step: 'human-approval',
          waitKind: 'awaiting-human',
          waitReason: 'Pending supervisor decision on human-approval',
        }));
        assert.equal(result.action, 'noop');
        assert.equal(result.evaluation.state, 'deliberate-wait');
        clock = saved;
      }
    }
    if (clock + timeout >= 23 * DAY) {
      clock = 23 * DAY;
      gate.submit({
        jiraKey: identity.jiraKey,
        run: identity.run,
        executionId: identity.executionId,
        gate: request.gate,
        revision: request.revision,
        actor: 'U123456',
        action: 'approve',
      });
      return true;
    }
    clock += timeout;
    return false;
  }, () => clock);

  assert.equal(outcome.action, 'approve');
  assert.deepEqual(humanReminders, [[0, 0], [1, DAY], [2, 8 * DAY], [3, 15 * DAY], [4, 22 * DAY]]);
  assert.equal(stuckAlerts.length, 0);
});

test('observationFromTemporalPendingActivity maps Temporal pending activity heartbeats and timeout failures', () => {
  const { observationFromTemporalPendingActivity } = require('../dist/stuck-work-monitor');

  const obs = observationFromTemporalPendingActivity({
    jiraKey: 'ERW-44',
    run: 3,
    workflowId: 'lead/ERW-44/3',
    executionId: 'exec-44-3',
    step: 'verify',
    waitKind: 'none',
    pendingActivity: {
      activityId: '12',
      activityType: { name: 'verifyNativeChange' },
      scheduledTime: { seconds: 1000 },
      lastStartedTime: { seconds: 1010 },
      lastHeartbeatTime: { seconds: 1060 },
      lastFailure: {
        message: 'activity Heartbeat timeout',
        timeoutFailureInfo: { timeoutType: 3 },
      },
    },
    heartbeatTimeoutMs: 30_000,
  });

  assert.equal(obs.activityId, '12');
  assert.equal(obs.activityType, 'verifyNativeChange');
  assert.equal(obs.activityStartedAt, new Date(1010 * 1000).toISOString());
  assert.equal(obs.lastHeartbeatAt, new Date(1060 * 1000).toISOString());
  assert.equal(obs.heartbeatTimedOut, true);
});

test('pollTemporalStuckWork detects stalled running workflows, skips deliberate waits, and recovers completed workflows', async () => {
  const { defaultStuckWorkConfig } = require('../dist/stuck-work');
  const { parseLeadWorkflowId, pollTemporalStuckWork } = require('../dist/stuck-work-monitor');

  assert.deepEqual(parseLeadWorkflowId('lead/ERW-44/2'), { jiraKey: 'ERW-44', run: 2 });
  assert.deepEqual(parseLeadWorkflowId('jira-lead/ERW-44/3'), { jiraKey: 'ERW-44', run: 3 });
  assert.equal(parseLeadWorkflowId('maintenance/backup-1'), null);

  const store = memoryStore();
  const sent = [];
  let clock = 10 * MINUTE;
  let running = [
    {
      workflowId: 'lead/ERW-44/1',
      runId: 'exec-44-poll-1',
      pendingActivities: [{
        activityId: 'act-1',
        activityType: { name: 'implementNativeChange' },
        lastStartedTime: { seconds: 0 },
        lastHeartbeatTime: { seconds: 60 },
      }],
    },
    {
      workflowId: 'jira-lead/ERW-45/1',
      runId: 'exec-45-poll-1',
      pendingActivities: [{
        activityId: 'act-2',
        activityType: { name: 'awaitHumanDecision' },
        lastStartedTime: { seconds: 0 },
        lastHeartbeatTime: { seconds: 0 },
      }],
    },
  ];
  const closedStatuses = new Map();

  const temporal = {
    workflow: {
      async *list() {
        for (const item of running) {
          yield { workflowId: item.workflowId, runId: item.runId };
        }
      },
      getHandle(workflowId) {
        return {
          async describe() {
            const active = running.find((item) => item.workflowId === workflowId);
            if (active) {
              return { status: { name: 'RUNNING' }, raw: { pendingActivities: active.pendingActivities } };
            }
            const statusName = closedStatuses.get(workflowId);
            if (statusName) return { status: { name: statusName }, raw: { pendingActivities: [] } };
            throw new Error('Workflow not found');
          },
        };
      },
    },
  };

  const first = await pollTemporalStuckWork({
    temporal,
    store,
    config: defaultStuckWorkConfig,
    supervisor: 'U123456',
    notifier: { async notifyStuckWork(payload) { sent.push(payload); } },
    now: () => clock,
    lookupWaitKind: async ({ jiraKey }) => (
      jiraKey === 'ERW-45'
        ? { waitKind: 'awaiting-human', waitReason: 'Pending human decision gate (human-approval).' }
        : { waitKind: 'none' }
    ),
  });

  assert.equal(first.workflowsChecked, 2);
  assert.equal(first.activitiesEvaluated, 2);
  assert.equal(first.alertsSent, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].incident.jiraKey, 'ERW-44');

  // Workflow completes -> next poll automatically recovers the incident
  clock = 12 * MINUTE;
  running = [];
  closedStatuses.set('lead/ERW-44/1', 'COMPLETED');

  const second = await pollTemporalStuckWork({
    temporal,
    store,
    config: defaultStuckWorkConfig,
    supervisor: 'U123456',
    notifier: { async notifyStuckWork(payload) { sent.push(payload); } },
    now: () => clock,
    lookupWaitKind: async () => ({ waitKind: 'none' }),
  });

  assert.equal(second.recovered, 1);
  assert.equal((await store.listActive()).length, 0);
  const byRun = await store.listByRun({ jiraKey: 'ERW-44', run: 1 });
  assert.equal(byRun[0].status, 'recovered');
  assert.match(byRun[0].recoveryDetail, /COMPLETED/);

  // Slack delivery failure on one stalled workflow does not block recovering another completed workflow
  await store.openOrUpdateAlertingIncident({
    jiraKey: 'ERW-46',
    run: 1,
    workflowId: 'lead/ERW-46/1',
    executionId: 'exec-46-poll-1',
    step: 'verify',
    activityId: 'act-46',
    activityType: 'verifyNativeChange',
    reason: 'delayed-heartbeat',
    lastHeartbeatAt: new Date(0).toISOString(),
    activityStartedAt: new Date(0).toISOString(),
    heartbeatAgeMs: 10 * MINUTE,
    elapsedMs: 10 * MINUTE,
    evaluatedAt: new Date(clock).toISOString(),
    alertedAt: new Date(clock).toISOString(),
    diagnosticLinks: {},
    detail: 'stalled',
  });
  closedStatuses.set('lead/ERW-46/1', 'COMPLETED');
  running = [{
    workflowId: 'lead/ERW-47/1',
    runId: 'exec-47-poll-1',
    pendingActivities: [{
      activityId: 'act-47',
      activityType: { name: 'implementNativeChange' },
      lastStartedTime: { seconds: 0 },
      lastHeartbeatTime: { seconds: 0 },
    }],
  }];
  const errors = [];
  const third = await pollTemporalStuckWork({
    temporal,
    store,
    config: defaultStuckWorkConfig,
    supervisor: 'U123456',
    notifier: {
      async notifyStuckWork() {
        throw new Error('n8n 503');
      },
    },
    now: () => clock + MINUTE,
    lookupWaitKind: async () => ({ waitKind: 'none' }),
    onError: (err) => errors.push(err),
  });
  assert.equal(errors.length, 1);
  assert.equal(third.recovered, 1);
  assert.equal((await store.listActive()).length, 1);
  assert.equal(store.notifications.messages.at(-1).state, 'uncertain');
});

test('two monitor replicas reserve a stuck-work alert once before sending', async () => {
  const { defaultStuckWorkConfig } = require('../dist/stuck-work');
  const { createStuckWorkMonitor } = require('../dist/stuck-work-monitor');
  const store = memoryStore();
  const deliveries = [];
  const notifier = {
    async notifyStuckWork(alert) {
      deliveries.push(alert);
      assert.equal(store.incidents.length, 1, 'incident must be committed before delivery');
    },
  };
  const replica = () => createStuckWorkMonitor({
    store, config: defaultStuckWorkConfig, supervisor: 'U123456', now: () => 6 * MINUTE, notifier,
  });
  const results = await Promise.all([replica().evaluateObservation(baseObservation()), replica().evaluateObservation(baseObservation())]);
  assert.equal(results.filter(result => result.alertSent).length, 1);
  assert.equal(deliveries.length, 1);
  assert.equal(store.incidents[0].alertCount, 1);
});

test('a replacement execution with the same activity ID reserves a different alert', async () => {
  const { defaultStuckWorkConfig } = require('../dist/stuck-work');
  const { createStuckWorkMonitor } = require('../dist/stuck-work-monitor');
  const store = memoryStore();
  const visible = [];
  const monitor = createStuckWorkMonitor({ store, config: defaultStuckWorkConfig, supervisor: 'U123456',
    now: () => 6 * MINUTE, notifier: { async notifyStuckWork(input) { visible.push(input.notificationId); } } });
  await monitor.evaluateObservation(baseObservation());
  await monitor.evaluateObservation(baseObservation({ executionId: 'replacement-execution' }));
  assert.equal(new Set(visible).size, 2);
  assert.equal(store.incidents.length, 2);
});

test('healthy or deliberate wait cancels a rejected pending alert before recovery can send it', async () => {
  const { defaultStuckWorkConfig } = require('../dist/stuck-work');
  const { createStuckWorkMonitor, recoverStuckWorkNotifications } = require('../dist/stuck-work-monitor');
  const { NotificationRejected } = require('../dist/background-notifications');
  const store = memoryStore();
  let sends = 0;
  const notifier = { async notifyStuckWork() { sends++; throw new NotificationRejected(); } };
  const monitor = createStuckWorkMonitor({ store, config: defaultStuckWorkConfig, supervisor: 'U123456',
    now: () => 6 * MINUTE, notifier });
  await monitor.evaluateObservation(baseObservation());
  await monitor.evaluateObservation(baseObservation({ waitKind: 'awaiting-human' }));
  assert.equal(store.notifications.messages[0].state, 'cancelled');
  assert.equal(await recoverStuckWorkNotifications(store, notifier), 0);
  assert.equal(sends, 1);
});

test('a rejected in-flight alert that recovered during delivery is cancelled instead of retried', async () => {
  const { defaultStuckWorkConfig } = require('../dist/stuck-work');
  const { createStuckWorkMonitor, recoverStuckWorkNotifications } = require('../dist/stuck-work-monitor');
  const { NotificationRejected } = require('../dist/background-notifications');
  const store = memoryStore();
  let started;
  let rejected;
  const sending = new Promise(resolve => { started = resolve; });
  const finish = new Promise(resolve => { rejected = resolve; });
  const notifier = { async notifyStuckWork() { started(); await finish; throw new NotificationRejected(); } };
  const monitor = createStuckWorkMonitor({ store, config: defaultStuckWorkConfig, supervisor: 'U123456',
    now: () => 6 * MINUTE, notifier });
  const alert = monitor.evaluateObservation(baseObservation());
  await sending;
  await monitor.evaluateObservation(baseObservation({ waitKind: 'awaiting-human' }));
  rejected();
  await alert;
  assert.equal(store.notifications.messages[0].state, 'cancelled');
  assert.equal(await recoverStuckWorkNotifications(store, notifier), 0);
});
