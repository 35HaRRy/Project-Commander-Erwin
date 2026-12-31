import './fixtures/test-auth-preload.mjs';
import { withMemoryNotifications } from './fixtures/memory-background-notifications.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomInt } from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { promisify } from 'node:util';

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);
const baseUrl = process.env.ERWIN_API_URL ?? 'http://127.0.0.1:3000';

const MINUTE = 60_000;

async function api(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    },
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function psql(sql, user = 'erwin') {
  const { stdout } = await execFileAsync('docker', [
    'compose', 'exec', '-T', 'postgres',
    'psql', '-U', user, '-d', 'erwin', '-v', 'ON_ERROR_STOP=1', '-tA', '-c', sql,
  ]);
  return stdout.trim();
}

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

test('Compose API and Postgres expose stuck-work config, persist incidents, enforce suppression/recovery, and respect deliberate waits', async () => {
  const health = await api('/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.status, 'ok');

  const configRes = await api('/stuck-work/config');
  assert.equal(configRes.status, 200);
  assert.equal(configRes.body.heartbeatStallThresholdMs, 5 * MINUTE);
  assert.equal(configRes.body.stepElapsedThresholdMs, 30 * MINUTE);
  assert.equal(configRes.body.repeatSuppressionMs, 30 * MINUTE);
  assert.equal(configRes.body.humanReminderSchedule.firstReminderHours, 24);
  assert.equal(configRes.body.humanReminderSchedule.repeatReminderDays, 7);
  assert.equal(configRes.body.humanReminderSchedule.autoCancel, false);

  const id = randomInt(1000, 9_999_999);
  const jiraKey = `STK-${id}`;
  const workflowId = `lead/${jiraKey}/1`;
  const executionId = `exec-stk-${id}`;
  const baseTime = Date.parse('2026-12-24T12:00:00.000Z');

  // 1. Delayed heartbeat opens an alerting incident
  const alertRes = await api('/stuck-work/evaluate', {
    method: 'POST',
    body: JSON.stringify({
      jiraKey,
      run: 1,
      workflowId,
      executionId,
      step: 'implement',
      activityId: 'act-1',
      activityType: 'implementNativeChange',
      waitKind: 'none',
      activityStartedAt: new Date(baseTime).toISOString(),
      lastHeartbeatAt: new Date(baseTime).toISOString(),
      heartbeatTimeoutMs: 10 * MINUTE,
      evaluatedAt: new Date(baseTime + 6 * MINUTE).toISOString(),
    }),
  });
  assert.equal(alertRes.status, 200);
  assert.equal(alertRes.body.action, 'alert');
  assert.equal(alertRes.body.incident.status, 'alerting');
  assert.equal(alertRes.body.incident.reason, 'delayed-heartbeat');
  assert.equal(alertRes.body.incident.alertCount, 1);
  assert.match(alertRes.body.incident.diagnosticLinks.taskUrl, new RegExp(`/api/dashboard/tasks/${jiraKey}/1$`));
  assert.match(alertRes.body.incident.diagnosticLinks.eventsUrl, new RegExp(`/simulated-runs/${jiraKey}/1/events$`));

  // 2. Repeat evaluation inside suppression window is suppressed
  const suppressRes = await api('/stuck-work/evaluate', {
    method: 'POST',
    body: JSON.stringify({
      jiraKey,
      run: 1,
      workflowId,
      executionId,
      step: 'implement',
      activityId: 'act-1',
      activityType: 'implementNativeChange',
      waitKind: 'none',
      activityStartedAt: new Date(baseTime).toISOString(),
      lastHeartbeatAt: new Date(baseTime).toISOString(),
      heartbeatTimeoutMs: 10 * MINUTE,
      evaluatedAt: new Date(baseTime + 8 * MINUTE).toISOString(),
    }),
  });
  assert.equal(suppressRes.status, 200);
  assert.equal(suppressRes.body.action, 'suppress');
  assert.equal(suppressRes.body.incident.alertCount, 1);
  assert.equal(suppressRes.body.incident.suppressedCount, 1);

  // 3. Escalation to heartbeat-timeout inside suppression window triggers an alert
  const timeoutRes = await api('/stuck-work/evaluate', {
    method: 'POST',
    body: JSON.stringify({
      jiraKey,
      run: 1,
      workflowId,
      executionId,
      step: 'implement',
      activityId: 'act-1',
      activityType: 'implementNativeChange',
      waitKind: 'none',
      activityStartedAt: new Date(baseTime).toISOString(),
      lastHeartbeatAt: new Date(baseTime).toISOString(),
      heartbeatTimeoutMs: 10 * MINUTE,
      heartbeatTimedOut: true,
      evaluatedAt: new Date(baseTime + 11 * MINUTE).toISOString(),
    }),
  });
  assert.equal(timeoutRes.status, 200);
  assert.equal(timeoutRes.body.action, 'alert');
  assert.equal(timeoutRes.body.incident.reason, 'heartbeat-timeout');
  assert.equal(timeoutRes.body.incident.alertCount, 2);

  // 4. Partial unique index prevents a duplicate active alerting incident for the same activity
  await assert.rejects(
    psql(`
      INSERT INTO stuck_work_incidents (
        jira_key, run, workflow_id, execution_id, step, activity_id, activity_type,
        status, reason, activity_started_at, heartbeat_age_ms, elapsed_ms,
        first_detected_at, last_evaluated_at, alert_count, suppressed_count
      )
      VALUES (
        ${sqlLiteral(jiraKey)}, 1, ${sqlLiteral(workflowId)}, ${sqlLiteral(executionId)},
        'implement', 'act-1', 'implementNativeChange',
        'alerting', 'delayed-heartbeat', '2026-12-24T12:00:00Z', 360000, 360000,
        '2026-12-24T12:06:00Z', '2026-12-24T12:06:00Z', 1, 0
      );
    `, 'event_writer'),
    /duplicate key value violates unique constraint|stuck_work_incidents_active_once/,
  );

  // 5. Recovery clears activeIncident and records recoveredAt
  const recoverRes = await api('/stuck-work/evaluate', {
    method: 'POST',
    body: JSON.stringify({
      jiraKey,
      run: 1,
      workflowId,
      executionId,
      step: 'implement',
      activityId: 'act-1',
      activityType: 'implementNativeChange',
      waitKind: 'none',
      activityStartedAt: new Date(baseTime + 12 * MINUTE).toISOString(),
      lastHeartbeatAt: new Date(baseTime + 12 * MINUTE).toISOString(),
      heartbeatTimeoutMs: 10 * MINUTE,
      evaluatedAt: new Date(baseTime + 13 * MINUTE).toISOString(),
    }),
  });
  assert.equal(recoverRes.status, 200);
  assert.equal(recoverRes.body.action, 'recover');
  assert.equal(recoverRes.body.incident.status, 'recovered');

  const runHistory = await api(`/runs/${jiraKey}/1/stuck-work`);
  assert.equal(runHistory.status, 200);
  assert.equal(runHistory.body.activeIncident, null);
  assert.equal(runHistory.body.incidents.length, 1);
  assert.equal(runHistory.body.incidents[0].status, 'recovered');

  // 5b. Pagination with status=recovered filters in SQL before applying LIMIT
  const newerAlertKey = `STK-${id + 2}`;
  const newerAlertRes = await api('/stuck-work/evaluate', {
    method: 'POST',
    body: JSON.stringify({
      jiraKey: newerAlertKey,
      run: 1,
      workflowId: `lead/${newerAlertKey}/1`,
      executionId: `exec-newer-${id}`,
      step: 'implement',
      activityId: 'act-newer-1',
      activityType: 'implementNativeChange',
      waitKind: 'none',
      activityStartedAt: new Date(baseTime + 20 * MINUTE).toISOString(),
      lastHeartbeatAt: new Date(baseTime + 20 * MINUTE).toISOString(),
      evaluatedAt: new Date(baseTime + 26 * MINUTE).toISOString(),
    }),
  });
  assert.equal(newerAlertRes.status, 200);
  const recoveredPage = await api('/stuck-work/incidents?status=recovered&limit=1');
  assert.equal(recoveredPage.status, 200);
  assert.equal(recoveredPage.body.incidents.length, 1);
  assert.equal(recoveredPage.body.incidents[0].status, 'recovered');

  // 6. Deliberate human wait and quota wait never open incidents
  const waitKey = `STK-${id + 1}`;
  for (const waitKind of ['awaiting-human', 'waiting-quota']) {
    const waitRes = await api('/stuck-work/evaluate', {
      method: 'POST',
      body: JSON.stringify({
        jiraKey: waitKey,
        run: 1,
        workflowId: `lead/${waitKey}/1`,
        executionId: `exec-wait-${id}`,
        step: waitKind === 'awaiting-human' ? 'human-approval' : 'implement',
        activityId: `act-${waitKind}`,
        activityType: 'wait',
        waitKind,
        activityStartedAt: new Date(baseTime).toISOString(),
        lastHeartbeatAt: new Date(baseTime).toISOString(),
        evaluatedAt: new Date(baseTime + 48 * 60 * MINUTE).toISOString(),
      }),
    });
    assert.equal(waitRes.status, 200);
    assert.equal(waitRes.body.action, 'noop');
    assert.equal(waitRes.body.evaluation.state, 'deliberate-wait');
  }

  // 7. event_reader role has SELECT access on stuck_work_incidents
  const count = await psql(
    `SELECT count(*) FROM stuck_work_incidents WHERE jira_key = ${sqlLiteral(jiraKey)}`,
    'event_reader',
  );
  assert.equal(count, '1');
});

test('stuck-work Slack notifier delivers actionable alerts over HTTP with Task, workflow, and diagnostic links', async () => {
  const Fastify = require('fastify');
  const { defaultStuckWorkConfig } = require('../dist/stuck-work');
  const { registerStuckWorkApi } = require('../dist/stuck-work-api');
  const { createStuckWorkSlackNotifier } = require('../dist/stuck-work-monitor');

  const delivered = [];
  const slackServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      delivered.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((resolve) => slackServer.listen(0, '127.0.0.1', resolve));
  const address = slackServer.address();
  const slackUrl = `http://127.0.0.1:${address.port}/webhook/slack-decision-delivery`;

  const incidents = [];
  const store = withMemoryNotifications({
    async findActiveIncident(key) {
      return incidents.find((i) =>
        i.status === 'alerting' && i.jiraKey === key.jiraKey && i.run === key.run
        && i.workflowId === key.workflowId && i.executionId === key.executionId && i.step === key.step && i.activityId === key.activityId) ?? null;
    },
    async openOrUpdateAlertingIncident(input) {
      const existing = await this.findActiveIncident(input);
      if (existing) {
        Object.assign(existing, {
          reason: input.reason,
          lastAlertedAt: input.alertedAt,
          alertCount: existing.alertCount + 1,
          updatedAt: input.evaluatedAt,
        });
        return { ...existing };
      }
      const created = {
        incidentId: `inc-${incidents.length + 1}`,
        ...input,
        status: 'alerting',
        firstDetectedAt: input.evaluatedAt,
        lastEvaluatedAt: input.evaluatedAt,
        lastAlertedAt: input.alertedAt,
        alertCount: 1,
        suppressedCount: 0,
        recoveredAt: null,
        recoveryDetail: null,
        createdAt: input.evaluatedAt,
        updatedAt: input.evaluatedAt,
      };
      incidents.push(created);
      return { ...created };
    },
    async incrementSuppressed(incidentId, evaluatedAt) {
      const item = incidents.find((i) => i.incidentId === incidentId);
      item.suppressedCount += 1;
      item.lastEvaluatedAt = evaluatedAt;
      return { ...item };
    },
    async markRecovered(incidentId, recoveredAt, recoveryDetail) {
      const item = incidents.find((i) => i.incidentId === incidentId);
      item.status = 'recovered';
      item.recoveredAt = recoveredAt;
      item.recoveryDetail = recoveryDetail;
      return { ...item };
    },
    async listByRun({ jiraKey, run }) {
      return incidents.filter((i) => i.jiraKey === jiraKey && i.run === run);
    },
    async listActive() {
      return incidents.filter((i) => i.status === 'alerting');
    },
    async listRecent() {
      return incidents;
    },
  });

  const app = Fastify();
  await app.register(registerStuckWorkApi, {
    store,
    config: {
      ...defaultStuckWorkConfig,
      publicApiBaseUrl: 'http://127.0.0.1:3000',
      temporalUiBaseUrl: 'http://127.0.0.1:8233',
    },
    supervisor: 'U999044',
    notifier: createStuckWorkSlackNotifier({ url: slackUrl, token: 'test-stuck-token' }),
  });

  try {
    const t0 = Date.parse('2026-12-24T13:00:00.000Z');
    const first = await app.inject({
      method: 'POST',
      url: '/stuck-work/evaluate',
      payload: {
        jiraKey: 'ERW-44',
        run: 1,
        workflowId: 'lead/ERW-44/1',
        executionId: 'exec-44-http',
        step: 'verify',
        activityId: 'act-verify-1',
        activityType: 'verifyNativeChange',
        waitKind: 'none',
        activityStartedAt: new Date(t0).toISOString(),
        lastHeartbeatAt: new Date(t0).toISOString(),
        evaluatedAt: new Date(t0 + 6 * MINUTE).toISOString(),
      },
    });
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().alertSent, true);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].authorization, 'Bearer test-stuck-token');
    assert.equal(delivered[0].body.recipient, 'U999044');
    assert.match(delivered[0].body.message.text, /ERW-44 Run 1/);
    assert.match(delivered[0].body.message.text, /lead\/ERW-44\/1/);
    assert.match(delivered[0].body.message.text, /http:\/\/127\.0\.0\.1:8233\/namespaces\/default\/workflows\/lead%2FERW-44%2F1\/exec-44-http/);

    // Repeat within suppression window sends no second HTTP Slack delivery
    const second = await app.inject({
      method: 'POST',
      url: '/stuck-work/evaluate',
      payload: {
        jiraKey: 'ERW-44',
        run: 1,
        workflowId: 'lead/ERW-44/1',
        executionId: 'exec-44-http',
        step: 'verify',
        activityId: 'act-verify-1',
        activityType: 'verifyNativeChange',
        waitKind: 'none',
        activityStartedAt: new Date(t0).toISOString(),
        lastHeartbeatAt: new Date(t0).toISOString(),
        evaluatedAt: new Date(t0 + 10 * MINUTE).toISOString(),
      },
    });
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().action, 'suppress');
    assert.equal(second.json().alertSent, false);
    assert.equal(delivered.length, 1);
  } finally {
    await app.close();
    await new Promise((resolve) => slackServer.close(resolve));
  }
});
