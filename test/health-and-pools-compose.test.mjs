import './fixtures/test-auth-preload.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

const apiBaseUrl = process.env.API_URL ?? 'http://127.0.0.1:3000';
const maintenanceBaseUrl = process.env.MAINTENANCE_URL ?? 'http://127.0.0.1:3001';
const maintenanceToken = process.env.MAINTENANCE_API_TOKEN ?? 'local-maintenance-token';

function psql(sql) {
  return execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin',
    '-v', 'ON_ERROR_STOP=1', '-Atc', sql], { encoding: 'utf8', timeout: 20_000 }).trim();
}

async function maintenanceRequest(path, body) {
  const response = await fetch(maintenanceBaseUrl + path, {
    signal: AbortSignal.timeout(5_000),
    headers: {
      authorization: `Bearer ${maintenanceToken}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}

test('compose: repeated liveness and readiness probes keep PostgreSQL query volume bounded', { skip: process.env.REPLAY_CHECK === '1' }, async () => {
  // Warm readiness once so one-time schema verification is already cached.
  const warmApi = await fetch(`${apiBaseUrl}/health/ready`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(warmApi.status, 200);
  const warmMaintenance = await maintenanceRequest('/maintenance/health/ready');
  assert.equal(warmMaintenance.status, 200);

  // 20 liveness polls on API and 10 on maintenance API must all succeed cheaply.
  for (let i = 0; i < 20; i++) {
    const res = await fetch(`${apiBaseUrl}/health/live`, { signal: AbortSignal.timeout(5_000) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.check, 'liveness');
  }
  for (let i = 0; i < 10; i++) {
    const res = await maintenanceRequest('/maintenance/health/live');
    assert.equal(res.status, 200);
    assert.equal(res.body.check, 'liveness');
  }

  // Measure PostgreSQL transaction count delta across 20 readiness polls.
  // Previously 20 polls of /health ran 20 * 53+ = 1,060+ table queries.
  const beforeXacts = Number(psql("SELECT xact_commit + xact_rollback FROM pg_stat_database WHERE datname = 'erwin'"));
  for (let i = 0; i < 20; i++) {
    const res = await fetch(`${apiBaseUrl}/health/ready`, { signal: AbortSignal.timeout(5_000) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.check, 'readiness');
  }
  const afterXacts = Number(psql("SELECT xact_commit + xact_rollback FROM pg_stat_database WHERE datname = 'erwin'"));
  const delta = afterXacts - beforeXacts;
  // Allow headroom for background worker/Temporal/compose activity, while proving
  // we are nowhere near the old 1,060+ queries from 53 schema checks per poll.
  assert.ok(delta < 400, `expected bounded transaction volume under 20 readiness probes, got delta=${delta}`);
});

test('compose: simulated database loss fails readiness while liveness stays healthy, and pool bounds protect exports/reports', { skip: process.env.REPLAY_CHECK === '1' }, async () => {
  const script = `
    import assert from 'node:assert/strict';
    import { once } from 'node:events';
    import { createConnection, createServer } from 'node:net';
    import Fastify from 'fastify';
    import { createApiPool } from './dist/api-pool.js';
    import { createBoundedPool } from './dist/db-pool.js';
    import { createHealthChecks, registerHealthRoutes } from './dist/health.js';

    const dbUrl = new URL(process.env.DATABASE_URL);
    let dropTraffic = false;
    const activeSockets = new Set();

    const proxy = createServer((clientSocket) => {
      if (dropTraffic) {
        clientSocket.destroy();
        return;
      }
      const upstream = createConnection({ host: dbUrl.hostname, port: Number(dbUrl.port || 5432) });
      activeSockets.add(clientSocket);
      activeSockets.add(upstream);
      const cleanup = () => {
        activeSockets.delete(clientSocket);
        activeSockets.delete(upstream);
      };
      clientSocket.on('close', cleanup);
      upstream.on('close', cleanup);
      clientSocket.on('error', () => upstream.destroy());
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');

    const proxiedUrl = new URL(dbUrl.href);
    proxiedUrl.hostname = '127.0.0.1';
    proxiedUrl.port = String(proxy.address().port);

    const env = {
      DB_POOL_MAX: '2',
      DB_CONNECTION_TIMEOUT_MS: '250',
      DB_IDLE_TIMEOUT_MS: '5000',
      DB_STATEMENT_TIMEOUT_MS: '150',
      DB_QUERY_TIMEOUT_MS: '400',
      DB_REPORT_POOL_MAX: '2',
      DB_REPORT_STATEMENT_TIMEOUT_MS: '5000',
      DB_REPORT_QUERY_TIMEOUT_MS: '6000',
      DB_EXPORT_POOL_MAX: '1',
      DB_EXPORT_STATEMENT_TIMEOUT_MS: '5000',
      DB_EXPORT_QUERY_TIMEOUT_MS: '6000',
    };

    const apiPool = createApiPool(proxiedUrl.href, () => undefined, 'api', env);
    const reportPool = createApiPool(proxiedUrl.href, () => undefined, 'api-report', env);
    const exportPool = createBoundedPool('maintenance-export', { connectionString: proxiedUrl.href }, () => undefined, env);
    const app = Fastify();
    registerHealthRoutes(app, {
      checks: createHealthChecks({
        pool: apiPool,
        checkTemporal: async () => undefined,
        requiredTables: ['lead_events', 'auth_users'],
        timeoutMs: 400,
      }),
    });

    try {
      // 1. Healthy state
      assert.equal((await app.inject({ method: 'GET', url: '/health/live' })).statusCode, 200);
      assert.equal((await app.inject({ method: 'GET', url: '/health/ready' })).statusCode, 200);

      // 2. OLTP statement_timeout cancels slow query, while report & export pools allow longer queries
      await assert.rejects(apiPool.query('SELECT pg_sleep(0.5)'), { code: '57014' });
      await reportPool.query('SELECT pg_sleep(0.25)');
      await exportPool.query('SELECT pg_sleep(0.25)');

      // 3. Pool acquisition bound rejects when single-connection export pool is held
      const held = await exportPool.connect();
      try {
        await assert.rejects(exportPool.query('SELECT 1'), /timeout/i);
      } finally {
        held.release();
      }

      // 4. Simulate database loss: liveness stays 200, readiness fails 503 promptly
      dropTraffic = true;
      for (const socket of activeSockets) socket.destroy();

      const liveDuringOutage = await app.inject({ method: 'GET', url: '/health/live' });
      assert.equal(liveDuringOutage.statusCode, 200);

      const started = Date.now();
      const readyDuringOutage = await app.inject({ method: 'GET', url: '/health/ready' });
      assert.equal(readyDuringOutage.statusCode, 503);
      assert.equal(readyDuringOutage.json().dependencies.database, 'error');
      assert.ok(Date.now() - started < 2_000);

      // 5. Restore database connectivity: readiness recovers to 200
      dropTraffic = false;
      const recovered = await app.inject({ method: 'GET', url: '/health/ready' });
      assert.equal(recovered.statusCode, 200);
      console.log('DB_LOSS_AND_POOL_BOUNDS_OK');
    } finally {
      await app.close();
      await Promise.all([apiPool.end(), reportPool.end(), exportPool.end()]);
      proxy.close();
    }
  `;

  const output = execFileSync('docker', ['compose', 'run', '--rm', '--no-deps', '-T', '--entrypoint', 'node',
    'api', '--input-type=module', '-'], { input: script, encoding: 'utf8', timeout: 60_000 });
  assert.match(output, /DB_LOSS_AND_POOL_BOUNDS_OK/);
});

test('compose: long reports and maintenance backups complete under bounded pools', { skip: process.env.REPLAY_CHECK === '1' }, async () => {
  // 1. Report endpoints complete via bounded reportPool
  const dashboardReports = await fetch(`${apiBaseUrl}/api/dashboard/reports`, { signal: AbortSignal.timeout(15_000) });
  assert.equal(dashboardReports.status, 200);
  const dashboardBody = await dashboardReports.json();
  assert.ok(Array.isArray(dashboardBody.runs));

  const outcomesReport = await fetch(`${apiBaseUrl}/reports/outcomes`, { signal: AbortSignal.timeout(15_000) });
  assert.equal(outcomesReport.status, 200);
  const outcomesBody = await outcomesReport.json();
  assert.ok(typeof outcomesBody.totals === 'object' && outcomesBody.totals !== null);
  assert.ok(Array.isArray(outcomesBody.taskStatistics));

  // 2. Maintenance backup completes with export transaction limits
  const started = await maintenanceRequest('/maintenance/backups', { trigger: 'health-pool-regression-test' });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const { workflowId } = started.body;

  const deadline = Date.now() + 90_000;
  let completed = null;
  while (Date.now() < deadline) {
    const report = await maintenanceRequest('/maintenance/reports');
    assert.equal(report.status, 200);
    completed = report.body.backups?.find((item) => item.workflowId === workflowId && item.status === 'succeeded');
    if (completed) break;
    const failed = report.body.backups?.find((item) => item.workflowId === workflowId && item.status === 'failed');
    assert.equal(failed, undefined, `Backup failed: ${JSON.stringify(failed)}`);
    await delay(250);
  }
  assert.ok(completed, 'Timed out waiting for maintenance backup to succeed');
  assert.equal(completed.details.format,'encrypted-jsonl-v2');
  assert.ok(completed.details.postgres.tablesChecked > 0);
  assert.ok(completed.details.encryptedBytes > 0);
});
