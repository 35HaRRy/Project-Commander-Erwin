import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';
import { resolveClientConfig } from './db-pool';
import { loadMigrations, runMigrations } from './schema-migrations';

async function connect(connectionString: string): Promise<Client> {
  for (let attempt = 0; ; attempt++) {
    const client = new Client(resolveClientConfig('migration', { connectionString }));
    try {
      await client.connect();
      return client;
    } catch (error) {
      await client.end().catch(() => undefined);
      if (attempt === 20) throw error;
      await delay(500 * Math.min(attempt + 1, 5));
    }
  }
}

async function main(): Promise<void> {
  const connectionString = process.env.MIGRATION_DATABASE_URL;
  if (!connectionString) throw new Error('Set MIGRATION_DATABASE_URL to a database owner connection string.');
  const directory = process.env.MIGRATIONS_DIRECTORY ?? 'db';
  const migrations = await loadMigrations(directory);
  const client = await connect(connectionString);
  try {
    const result = await runMigrations(client, migrations, (message) => console.log(message));
    if (result.baselined.length) console.log(`Recorded ${result.baselined.length} migrations already applied by initialization: ${result.baselined.join(', ')}`);
    console.log(`Schema up to date: ${result.applied.length} applied, ${result.alreadyApplied.length + result.baselined.length} already applied.`);
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
