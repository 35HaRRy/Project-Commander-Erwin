import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';

export interface HealthCheckOptions {
  pool: Pick<Pool, 'query'>;
  checkTemporal: (timeoutMs: number) => Promise<unknown>;
  requiredTables?: readonly string[];
  timeoutMs?: number;
}

export interface ReadinessResult {
  ok: boolean;
  statusCode: 200 | 503;
  body: {
    status: 'ok' | 'unavailable';
    check: 'readiness';
    dependencies: {
      database: 'ok' | 'error';
      temporal: 'ok' | 'error';
      schema?: 'ok' | 'error';
    };
    missingTables?: string[];
  };
}

export interface HealthChecks {
  liveness(): { status: 'ok'; check: 'liveness' };
  readiness(): Promise<ReadinessResult>;
}

export function resolveHealthCheckTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.HEALTH_CHECK_TIMEOUT_MS?.trim();
  if (!raw) return 2_000;
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error('HEALTH_CHECK_TIMEOUT_MS must be a positive integer between 50 and 30000.');
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 50 || value > 30_000) {
    throw new Error('HEALTH_CHECK_TIMEOUT_MS must be a positive integer between 50 and 30000.');
  }
  return value;
}

async function withTimeout<T>(operation: () => Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([operation(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createHealthChecks(options: HealthCheckOptions): HealthChecks {
  const requiredTables = [...(options.requiredTables ?? [])];
  const timeoutMs = options.timeoutMs ?? resolveHealthCheckTimeoutMs();
  let schemaVerified = requiredTables.length === 0;

  async function checkDatabaseAndSchema(): Promise<{ databaseOk: boolean; schemaOk: boolean; missingTables?: string[] }> {
    try {
      await withTimeout(() => options.pool.query('SELECT 1'), timeoutMs, 'Database readiness probe');
    } catch {
      return { databaseOk: false, schemaOk: schemaVerified };
    }

    if (schemaVerified) {
      return { databaseOk: true, schemaOk: true };
    }

    try {
      const result = await withTimeout(
        () => options.pool.query<{ table_name: string }>(
          `SELECT t AS table_name
           FROM unnest($1::text[]) AS t
           WHERE to_regclass('public.' || quote_ident(t)) IS NULL
              OR NOT has_table_privilege(to_regclass('public.' || quote_ident(t)), 'SELECT')`,
          [requiredTables],
        ),
        timeoutMs,
        'Database schema readiness probe',
      );
      const missingTables = result.rows.map((row) => row.table_name);
      if (missingTables.length > 0) {
        return { databaseOk: true, schemaOk: false, missingTables };
      }
      schemaVerified = true;
      return { databaseOk: true, schemaOk: true };
    } catch {
      return { databaseOk: false, schemaOk: false };
    }
  }

  async function checkTemporal(): Promise<boolean> {
    try {
      await withTimeout(() => options.checkTemporal(timeoutMs), timeoutMs, 'Temporal readiness probe');
      return true;
    } catch {
      return false;
    }
  }

  return {
    liveness() {
      return { status: 'ok', check: 'liveness' };
    },
    async readiness(): Promise<ReadinessResult> {
      const [db, temporalOk] = await Promise.all([checkDatabaseAndSchema(), checkTemporal()]);
      const ok = db.databaseOk && db.schemaOk && temporalOk;
      return {
        ok,
        statusCode: ok ? 200 : 503,
        body: {
          status: ok ? 'ok' : 'unavailable',
          check: 'readiness',
          dependencies: {
            database: db.databaseOk ? 'ok' : 'error',
            temporal: temporalOk ? 'ok' : 'error',
            ...(db.databaseOk && !db.schemaOk ? { schema: 'error' as const } : {}),
          },
          ...(db.missingTables && db.missingTables.length > 0 ? { missingTables: db.missingTables } : {}),
        },
      };
    },
  };
}

export function registerHealthRoutes(
  app: FastifyInstance,
  options: { prefix?: string; checks: HealthChecks },
): void {
  const prefix = (options.prefix ?? '').replace(/\/+$/, '');

  app.get(`${prefix}/health/live`, async () => options.checks.liveness());

  const handleReadiness = async (_request: unknown, reply: { code: (code: number) => { send: (body: unknown) => unknown } }) => {
    const result = await options.checks.readiness();
    return reply.code(result.statusCode).send(result.body);
  };

  app.get(`${prefix}/health/ready`, handleReadiness);
  app.get(`${prefix}/health`, handleReadiness);
}
