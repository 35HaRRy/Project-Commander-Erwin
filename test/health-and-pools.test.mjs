import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import test from 'node:test';
import Fastify from 'fastify';
import {
  DEFAULT_POOL_PROFILES,
  createBoundedPool,
  resolveClientConfig,
  resolveExportLimits,
  resolvePoolConfig,
} from '../dist/db-pool.js';
import { createApiPool } from '../dist/api-pool.js';
import { createHealthChecks, registerHealthRoutes } from '../dist/health.js';

test('resolvePoolConfig bounds max, acquisition, idle, statement, and query timeouts for every service profile', () => {
  const expectedProfiles = [
    'api',
    'api-report',
    'worker',
    'worker-fence',
    'maintenance-api',
    'maintenance-writer',
    'maintenance-export',
    'migration',
    'cli',
  ];

  for (const profile of expectedProfiles) {
    assert.ok(DEFAULT_POOL_PROFILES[profile], `missing profile ${profile}`);
    const config = resolvePoolConfig(profile, { connectionString: 'postgresql://user:pass@localhost:5432/erwin' }, {});
    assert.ok(Number.isInteger(config.max) && config.max >= 1 && config.max <= 50, `${profile}.max`);
    assert.ok(Number.isInteger(config.connectionTimeoutMillis) && config.connectionTimeoutMillis > 0, `${profile}.connectionTimeoutMillis`);
    assert.ok(Number.isInteger(config.idleTimeoutMillis) && config.idleTimeoutMillis > 0, `${profile}.idleTimeoutMillis`);
    assert.ok(Number.isInteger(config.statement_timeout) && config.statement_timeout > 0, `${profile}.statement_timeout`);
    assert.ok(Number.isInteger(config.query_timeout) && config.query_timeout >= config.statement_timeout, `${profile}.query_timeout`);
  }

  const apiConfig = resolvePoolConfig('api', { connectionString: 'postgresql://localhost/erwin' }, {});
  const reportConfig = resolvePoolConfig('api-report', { connectionString: 'postgresql://localhost/erwin' }, {});
  const exportConfig = resolvePoolConfig('maintenance-export', { connectionString: 'postgresql://localhost/erwin' }, {});
  assert.ok(reportConfig.statement_timeout > apiConfig.statement_timeout, 'report statement_timeout should exceed OLTP api timeout');
  assert.ok(exportConfig.statement_timeout > reportConfig.statement_timeout, 'export statement_timeout should exceed report timeout');
  assert.ok(exportConfig.max <= apiConfig.max, 'export pool max should remain tightly bounded');
});

test('resolvePoolConfig and resolveExportLimits honor environment overrides and reject invalid values', () => {
  const env = {
    DB_POOL_MAX: '7',
    DB_CONNECTION_TIMEOUT_MS: '2500',
    DB_IDLE_TIMEOUT_MS: '15000',
    DB_STATEMENT_TIMEOUT_MS: '4000',
    DB_QUERY_TIMEOUT_MS: '5000',
    DB_REPORT_POOL_MAX: '4',
    DB_REPORT_STATEMENT_TIMEOUT_MS: '45000',
    DB_REPORT_QUERY_TIMEOUT_MS: '50000',
    DB_EXPORT_POOL_MAX: '2',
    DB_EXPORT_STATEMENT_TIMEOUT_MS: '180000',
    DB_EXPORT_QUERY_TIMEOUT_MS: '185000',
    DB_EXPORT_IDLE_IN_TX_TIMEOUT_MS: '200000',
  };

  const apiConfig = resolvePoolConfig('api', { connectionString: 'postgresql://localhost/erwin' }, env);
  assert.equal(apiConfig.max, 7);
  assert.equal(apiConfig.connectionTimeoutMillis, 2500);
  assert.equal(apiConfig.idleTimeoutMillis, 15000);
  assert.equal(apiConfig.statement_timeout, 4000);
  assert.equal(apiConfig.query_timeout, 5000);

  const reportConfig = resolvePoolConfig('api-report', { connectionString: 'postgresql://localhost/erwin' }, env);
  assert.equal(reportConfig.max, 4);
  assert.equal(reportConfig.statement_timeout, 45000);
  assert.equal(reportConfig.query_timeout, 50000);

  const exportConfig = resolvePoolConfig('maintenance-export', { connectionString: 'postgresql://localhost/erwin' }, env);
  assert.equal(exportConfig.max, 2);
  assert.equal(exportConfig.statement_timeout, 180000);
  assert.equal(exportConfig.query_timeout, 185000);

  const exportLimits = resolveExportLimits(env);
  assert.equal(exportLimits.statementTimeoutMs, 180000);
  assert.equal(exportLimits.idleInTransactionSessionTimeoutMs, 200000);

  const clientConfig = resolveClientConfig('migration', { connectionString: 'postgresql://localhost/erwin' }, {});
  assert.ok(clientConfig.connectionTimeoutMillis > 0);
  assert.ok(clientConfig.statement_timeout >= 60_000);
  assert.ok(clientConfig.query_timeout >= clientConfig.statement_timeout);

  assert.throws(
    () => resolvePoolConfig('api', { connectionString: 'postgresql://localhost/erwin' }, { DB_POOL_MAX: '0' }),
    /DB_POOL_MAX/,
  );
  assert.throws(
    () => resolvePoolConfig('api', { connectionString: 'postgresql://localhost/erwin' }, { DB_STATEMENT_TIMEOUT_MS: 'abc' }),
    /DB_STATEMENT_TIMEOUT_MS/,
  );
});

test('createApiPool and createBoundedPool enforce acquisition timeout when database accepts TCP but stalls', async (t) => {
  const server = createServer(() => {
    // Intentionally accept TCP and never send PostgreSQL handshake bytes.
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });

  const connectionString = `postgresql://test@127.0.0.1:${server.address().port}/erwin`;
  const env = { DB_CONNECTION_TIMEOUT_MS: '120', DB_QUERY_TIMEOUT_MS: '200', DB_STATEMENT_TIMEOUT_MS: '150' };

  const apiPool = createApiPool(connectionString, () => undefined, 'api', env);
  t.after(async () => { await apiPool.end().catch(() => undefined); });
  const startedApi = Date.now();
  await assert.rejects(apiPool.query('SELECT 1'), /timeout/i);
  assert.ok(Date.now() - startedApi < 2_000, 'apiPool acquisition timeout should fail promptly');

  const workerPool = createBoundedPool('worker', { connectionString }, () => undefined, env);
  t.after(async () => { await workerPool.end().catch(() => undefined); });
  const startedWorker = Date.now();
  await assert.rejects(workerPool.query('SELECT 1'), /timeout/i);
  assert.ok(Date.now() - startedWorker < 2_000, 'workerPool acquisition timeout should fail promptly');
});

test('health checks separate cheap liveness (0 queries) from readiness and avoid repeated schema checks', async (t) => {
  const queries = [];
  let temporalCalls = 0;
  let dbHealthy = true;
  let temporalHealthy = true;
  let missingTables = [];

  const fakePool = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (!dbHealthy) {
        throw new Error('terminating connection due to administrator command');
      }
      if (String(sql).includes('to_regclass')) {
        return { rows: missingTables.map((table_name) => ({ table_name })) };
      }
      return { rows: [{ ok: 1 }] };
    },
  };

  const checks = createHealthChecks({
    pool: fakePool,
    checkTemporal: async () => {
      temporalCalls++;
      if (!temporalHealthy) throw new Error('temporal unavailable');
    },
    requiredTables: ['lead_events', 'auth_users', 'task_plans'],
    timeoutMs: 200,
  });

  const app = Fastify();
  registerHealthRoutes(app, { checks });
  t.after(async () => { await app.close(); });

  // Repeated liveness probes execute zero DB queries and zero Temporal calls.
  for (let i = 0; i < 10; i++) {
    const res = await app.inject({ method: 'GET', url: '/health/live' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: 'ok', check: 'liveness' });
  }
  assert.equal(queries.length, 0);
  assert.equal(temporalCalls, 0);

  // First readiness probe runs SELECT 1 + 1 single schema check query + 1 Temporal check.
  const firstReady = await app.inject({ method: 'GET', url: '/health/ready' });
  assert.equal(firstReady.statusCode, 200);
  assert.equal(firstReady.json().status, 'ok');
  assert.equal(firstReady.json().check, 'readiness');
  assert.equal(queries.length, 2);
  assert.equal(temporalCalls, 1);

  // Subsequent 10 readiness probes run only 1 SELECT 1 each (no schema re-check).
  for (let i = 0; i < 10; i++) {
    const res = await app.inject({ method: 'GET', url: i % 2 === 0 ? '/health/ready' : '/health' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().status, 'ok');
  }
  assert.equal(queries.length, 2 + 10);
  assert.equal(queries.filter((q) => String(q.sql).includes('to_regclass')).length, 1);
  assert.equal(temporalCalls, 11);

  // Simulate database loss: liveness stays 200, readiness fails with 503.
  dbHealthy = false;
  const liveDuringDbLoss = await app.inject({ method: 'GET', url: '/health/live' });
  assert.equal(liveDuringDbLoss.statusCode, 200);

  const readyDuringDbLoss = await app.inject({ method: 'GET', url: '/health/ready' });
  assert.equal(readyDuringDbLoss.statusCode, 503);
  assert.equal(readyDuringDbLoss.json().status, 'unavailable');
  assert.equal(readyDuringDbLoss.json().dependencies.database, 'error');

  // Recover DB, simulate Temporal loss: liveness stays 200, readiness fails with 503.
  dbHealthy = true;
  temporalHealthy = false;
  const liveDuringTemporalLoss = await app.inject({ method: 'GET', url: '/health/live' });
  assert.equal(liveDuringTemporalLoss.statusCode, 200);

  const readyDuringTemporalLoss = await app.inject({ method: 'GET', url: '/health/ready' });
  assert.equal(readyDuringTemporalLoss.statusCode, 503);
  assert.equal(readyDuringTemporalLoss.json().dependencies.database, 'ok');
  assert.equal(readyDuringTemporalLoss.json().dependencies.temporal, 'error');

  // Recover both -> readiness returns 200 again.
  temporalHealthy = true;
  const recovered = await app.inject({ method: 'GET', url: '/health/ready' });
  assert.equal(recovered.statusCode, 200);
  assert.equal(recovered.json().status, 'ok');
});

test('readiness probe fails with 503 when required schema tables are missing and recovers once present', async (t) => {
  let missingTables = ['task_plans'];
  const fakePool = {
    async query(sql) {
      if (String(sql).includes('to_regclass')) {
        return { rows: missingTables.map((table_name) => ({ table_name })) };
      }
      return { rows: [{ ok: 1 }] };
    },
  };
  const checks = createHealthChecks({
    pool: fakePool,
    checkTemporal: async () => undefined,
    requiredTables: ['lead_events', 'task_plans'],
    timeoutMs: 200,
  });

  const app = Fastify();
  registerHealthRoutes(app, { prefix: '/maintenance', checks });
  t.after(async () => { await app.close(); });

  const beforeMigration = await app.inject({ method: 'GET', url: '/maintenance/health/ready' });
  assert.equal(beforeMigration.statusCode, 503);
  assert.equal(beforeMigration.json().dependencies.schema, 'error');

  missingTables = [];
  const afterMigration = await app.inject({ method: 'GET', url: '/maintenance/health/ready' });
  assert.equal(afterMigration.statusCode, 200);
  assert.equal(afterMigration.json().status, 'ok');
});

test('readiness probe bounds hanging dependency checks by timeoutMs', async (t) => {
  const hangingPool = {
    query: () => new Promise(() => undefined),
  };
  const checks = createHealthChecks({
    pool: hangingPool,
    checkTemporal: async () => undefined,
    requiredTables: [],
    timeoutMs: 80,
  });

  const app = Fastify();
  registerHealthRoutes(app, { checks });
  t.after(async () => { await app.close(); });

  const started = Date.now();
  const res = await app.inject({ method: 'GET', url: '/health/ready' });
  assert.equal(res.statusCode, 503);
  assert.ok(Date.now() - started < 1_000, 'readiness probe should abort promptly on timeout');
});

test('evidence readers share SQL concurrency across stores using the same report pool', async () => {
  const { pgTaskPrReportStore } = await import('../dist/task-pr-report-store.js');
  for (const max of [1, 3]) {
    let active = 0;
    let peak = 0;
    let calls = 0;
    const pool = {
      options: { max },
      async query() {
        active++;
        calls++;
        peak = Math.max(peak, active);
        try {
          assert.ok(active <= max, 'do not queue evidence SQL inside the connection pool');
          await new Promise((resolve) => setTimeout(resolve, 1));
          return { rows: [] };
        } finally {
          active--;
        }
      },
    };
    const firstStore = pgTaskPrReportStore(pool);
    const secondStore = pgTaskPrReportStore(pool);
    assert.deepEqual(await Promise.all([
      firstStore.readRunEvidence({ jiraKey: 'TEST-1', run: 1 }),
      firstStore.readRunEvidence({ jiraKey: 'TEST-2', run: 1 }),
      secondStore.readRunEvidence({ jiraKey: 'TEST-3', run: 1 }),
    ]), [null, null, null]);
    assert.equal(calls, 51);
    assert.equal(peak, max);
  }
});
