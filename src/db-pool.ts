import { Pool, type ClientConfig, type PoolConfig } from 'pg';

export type PoolProfileName =
  | 'api'
  | 'api-report'
  | 'worker'
  | 'worker-fence'
  | 'maintenance-api'
  | 'maintenance-writer'
  | 'maintenance-export'
  | 'migration'
  | 'cli';

export interface PoolBounds {
  readonly max: number;
  readonly connectionTimeoutMillis: number;
  readonly idleTimeoutMillis: number;
  readonly statement_timeout: number;
  readonly query_timeout: number;
}

export interface ExportLimits {
  readonly statementTimeoutMs: number;
  readonly idleInTransactionSessionTimeoutMs: number;
}

export const DEFAULT_POOL_PROFILES: Readonly<Record<PoolProfileName, PoolBounds>> = {
  api: {
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 15_000,
    query_timeout: 20_000,
  },
  'api-report': {
    max: 3,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 60_000,
    query_timeout: 65_000,
  },
  worker: {
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 30_000,
    query_timeout: 35_000,
  },
  'worker-fence': {
    max: 2,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 30_000,
    query_timeout: 35_000,
  },
  'maintenance-api': {
    max: 5,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 15_000,
    query_timeout: 20_000,
  },
  'maintenance-writer': {
    max: 4,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 120_000,
    query_timeout: 125_000,
  },
  'maintenance-export': {
    max: 2,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 300_000,
    query_timeout: 305_000,
  },
  migration: {
    max: 1,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 10_000,
    statement_timeout: 120_000,
    query_timeout: 125_000,
  },
  cli: {
    max: 2,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 10_000,
    statement_timeout: 15_000,
    query_timeout: 20_000,
  },
};

function parsePositiveIntEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min = 1,
  max = 3_600_000,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(`${name} must be a positive integer between ${min} and ${max}.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a positive integer between ${min} and ${max}.`);
  }
  return value;
}

function hasEnv(env: NodeJS.ProcessEnv, name: string): boolean {
  return Boolean(env[name]?.trim());
}

export function resolveExportLimits(env: NodeJS.ProcessEnv = process.env): ExportLimits {
  const statementTimeoutMs = parsePositiveIntEnv(
    env,
    'DB_EXPORT_STATEMENT_TIMEOUT_MS',
    DEFAULT_POOL_PROFILES['maintenance-export'].statement_timeout,
  );
  const idleInTransactionSessionTimeoutMs = parsePositiveIntEnv(
    env,
    'DB_EXPORT_IDLE_IN_TX_TIMEOUT_MS',
    Math.max(statementTimeoutMs, 300_000),
  );
  return {
    statementTimeoutMs,
    idleInTransactionSessionTimeoutMs,
  };
}

export function resolvePoolConfig(
  profile: PoolProfileName,
  baseConfig: PoolConfig,
  env: NodeJS.ProcessEnv = process.env,
): PoolConfig & PoolBounds {
  const defaults = DEFAULT_POOL_PROFILES[profile];

  let max = baseConfig.max ?? defaults.max;
  let connectionTimeoutMillis = baseConfig.connectionTimeoutMillis ?? defaults.connectionTimeoutMillis;
  let idleTimeoutMillis = baseConfig.idleTimeoutMillis ?? defaults.idleTimeoutMillis;
  let statementTimeout = typeof baseConfig.statement_timeout === 'number'
    ? baseConfig.statement_timeout
    : defaults.statement_timeout;
  let queryTimeout = typeof baseConfig.query_timeout === 'number'
    ? baseConfig.query_timeout
    : defaults.query_timeout;

  if (profile === 'api-report') {
    max = parsePositiveIntEnv(env, 'DB_REPORT_POOL_MAX', max, 1, 50);
    connectionTimeoutMillis = parsePositiveIntEnv(
      env,
      hasEnv(env, 'DB_REPORT_CONNECTION_TIMEOUT_MS') ? 'DB_REPORT_CONNECTION_TIMEOUT_MS' : 'DB_CONNECTION_TIMEOUT_MS',
      connectionTimeoutMillis,
    );
    idleTimeoutMillis = parsePositiveIntEnv(env, 'DB_IDLE_TIMEOUT_MS', idleTimeoutMillis);
    statementTimeout = parsePositiveIntEnv(env, 'DB_REPORT_STATEMENT_TIMEOUT_MS', statementTimeout);
    queryTimeout = hasEnv(env, 'DB_REPORT_QUERY_TIMEOUT_MS')
      ? parsePositiveIntEnv(env, 'DB_REPORT_QUERY_TIMEOUT_MS', queryTimeout)
      : Math.max(queryTimeout, statementTimeout + 5_000);
  } else if (profile === 'maintenance-export') {
    max = parsePositiveIntEnv(env, 'DB_EXPORT_POOL_MAX', max, 1, 20);
    connectionTimeoutMillis = parsePositiveIntEnv(
      env,
      hasEnv(env, 'DB_EXPORT_CONNECTION_TIMEOUT_MS') ? 'DB_EXPORT_CONNECTION_TIMEOUT_MS' : 'DB_CONNECTION_TIMEOUT_MS',
      connectionTimeoutMillis,
    );
    idleTimeoutMillis = parsePositiveIntEnv(env, 'DB_IDLE_TIMEOUT_MS', idleTimeoutMillis);
    statementTimeout = parsePositiveIntEnv(env, 'DB_EXPORT_STATEMENT_TIMEOUT_MS', statementTimeout);
    queryTimeout = hasEnv(env, 'DB_EXPORT_QUERY_TIMEOUT_MS')
      ? parsePositiveIntEnv(env, 'DB_EXPORT_QUERY_TIMEOUT_MS', queryTimeout)
      : Math.max(queryTimeout, statementTimeout + 5_000);
  } else if (profile === 'maintenance-writer') {
    max = parsePositiveIntEnv(env, 'DB_MAINTENANCE_WRITER_POOL_MAX', max, 1, 20);
    connectionTimeoutMillis = parsePositiveIntEnv(env, 'DB_CONNECTION_TIMEOUT_MS', connectionTimeoutMillis);
    idleTimeoutMillis = parsePositiveIntEnv(env, 'DB_IDLE_TIMEOUT_MS', idleTimeoutMillis);
    statementTimeout = parsePositiveIntEnv(env, 'DB_MAINTENANCE_WRITER_STATEMENT_TIMEOUT_MS', statementTimeout);
    queryTimeout = hasEnv(env, 'DB_MAINTENANCE_WRITER_QUERY_TIMEOUT_MS')
      ? parsePositiveIntEnv(env, 'DB_MAINTENANCE_WRITER_QUERY_TIMEOUT_MS', queryTimeout)
      : Math.max(queryTimeout, statementTimeout + 5_000);
  } else if (profile === 'migration') {
    connectionTimeoutMillis = parsePositiveIntEnv(env, 'DB_CONNECTION_TIMEOUT_MS', connectionTimeoutMillis);
    idleTimeoutMillis = parsePositiveIntEnv(env, 'DB_IDLE_TIMEOUT_MS', idleTimeoutMillis);
    statementTimeout = parsePositiveIntEnv(env, 'DB_MIGRATION_STATEMENT_TIMEOUT_MS', statementTimeout);
    queryTimeout = Math.max(queryTimeout, statementTimeout + 5_000);
  } else {
    if (profile !== 'worker-fence' && baseConfig.max === undefined) {
      max = parsePositiveIntEnv(env, 'DB_POOL_MAX', max, 1, 50);
    }
    connectionTimeoutMillis = parsePositiveIntEnv(env, 'DB_CONNECTION_TIMEOUT_MS', connectionTimeoutMillis);
    idleTimeoutMillis = parsePositiveIntEnv(env, 'DB_IDLE_TIMEOUT_MS', idleTimeoutMillis);
    statementTimeout = parsePositiveIntEnv(env, 'DB_STATEMENT_TIMEOUT_MS', statementTimeout);
    queryTimeout = hasEnv(env, 'DB_QUERY_TIMEOUT_MS')
      ? parsePositiveIntEnv(env, 'DB_QUERY_TIMEOUT_MS', queryTimeout)
      : Math.max(queryTimeout, statementTimeout + 5_000);
  }

  return {
    ...baseConfig,
    max,
    connectionTimeoutMillis,
    idleTimeoutMillis,
    statement_timeout: statementTimeout,
    query_timeout: queryTimeout,
  };
}

export function resolveClientConfig(
  profile: PoolProfileName,
  baseConfig: ClientConfig,
  env: NodeJS.ProcessEnv = process.env,
): ClientConfig & Pick<PoolBounds, 'connectionTimeoutMillis' | 'statement_timeout' | 'query_timeout'> {
  const poolConfig = resolvePoolConfig(profile, baseConfig, env);
  return {
    ...baseConfig,
    connectionTimeoutMillis: poolConfig.connectionTimeoutMillis,
    statement_timeout: poolConfig.statement_timeout,
    query_timeout: poolConfig.query_timeout,
  };
}

export function createBoundedPool(
  profile: PoolProfileName,
  baseConfig: PoolConfig,
  onIdleError: (error: Error) => void,
  env: NodeJS.ProcessEnv = process.env,
): Pool {
  const pool = new Pool(resolvePoolConfig(profile, baseConfig, env));
  pool.on('error', onIdleError);
  return pool;
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.trunc(concurrency), items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await mapper(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}
