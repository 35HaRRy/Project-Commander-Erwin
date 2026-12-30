import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';
import { resolveClientConfig } from './db-pool';
import {
  assertProductionRuntimeConfig,
  resolveDatabaseConnectionString,
  synchronizeApplicationRolePasswords,
} from './deployment-security';
import { loadMigrations, runMigrations } from './schema-migrations';

function isInvalidPasswordError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === '28P01');
}

async function connect(connectionString: string): Promise<Client> {
  for (let attempt = 0; ; attempt++) {
    const client = new Client(resolveClientConfig('migration', { connectionString }));
    try {
      await client.connect();
      return client;
    } catch (error) {
      await client.end().catch(() => undefined);
      if (isInvalidPasswordError(error) || attempt === 20) throw error;
      await delay(500 * Math.min(attempt + 1, 5));
    }
  }
}

async function rotateOwnerPasswordFromPrevious(
  targetConnectionString: string,
  previousConnectionString: string,
  log: (message: string) => void,
): Promise<void> {
  const targetUrl = new URL(targetConnectionString);
  const targetRole = decodeURIComponent(targetUrl.username);
  const targetPassword = decodeURIComponent(targetUrl.password);
  if (!targetRole || !targetPassword) {
    throw new Error('MIGRATION_DATABASE_URL must include both username and password to rotate owner credentials.');
  }
  const previousClient = await connect(previousConnectionString);
  try {
    const { rows: identRows } = await previousClient.query<{ ident: string }>('SELECT quote_ident($1) AS ident', [targetRole]);
    const { rows: literalRows } = await previousClient.query<{ literal: string }>('SELECT quote_literal($1) AS literal', [targetPassword]);
    await previousClient.query(`ALTER ROLE ${identRows[0].ident} PASSWORD ${literalRows[0].literal}`);
    log(`Rotated database owner role "${targetRole}" credentials.`);
  } finally {
    await previousClient.end();
  }
}

async function connectWithRotation(
  connectionString: string,
  previousConnectionString: string | undefined,
  log: (message: string) => void,
): Promise<Client> {
  try {
    return await connect(connectionString);
  } catch (error) {
    if (!previousConnectionString?.trim() || !isInvalidPasswordError(error)) {
      throw error;
    }
    await rotateOwnerPasswordFromPrevious(connectionString, previousConnectionString.trim(), log);
    return connect(connectionString);
  }
}

async function main(): Promise<void> {
  assertProductionRuntimeConfig('migrate', process.env);
  const connectionString = resolveDatabaseConnectionString(
    process.env.MIGRATION_DATABASE_URL,
    process.env.MIGRATION_DATABASE_PASSWORD,
  );
  if (!connectionString) throw new Error('Set MIGRATION_DATABASE_URL to a database owner connection string.');
  const previousConnectionString = resolveDatabaseConnectionString(
    process.env.MIGRATION_PREVIOUS_DATABASE_URL,
    process.env.MIGRATION_PREVIOUS_DATABASE_PASSWORD,
  );
  const directory = process.env.MIGRATIONS_DIRECTORY ?? 'db';
  const migrations = await loadMigrations(directory);
  const log = (message: string) => console.log(message);
  const client = await connectWithRotation(connectionString, previousConnectionString, log);
  try {
    const result = await runMigrations(client, migrations, log);
    if (result.baselined.length) {
      console.log(`Recorded ${result.baselined.length} migrations already applied by initialization: ${result.baselined.join(', ')}`);
    }
    await synchronizeApplicationRolePasswords(client, process.env, log);
    console.log(`Schema up to date: ${result.applied.length} applied, ${result.alreadyApplied.length + result.baselined.length} already applied.`);
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
