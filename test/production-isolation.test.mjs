import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';
import {
  assertProductionRuntimeConfig,
  LEGACY_LOCAL_SECRETS,
  resolveDatabaseConnectionString,
} from '../dist/deployment-security.js';

const migrationFiles = (await readdir('db')).filter((name) => /^\d{3}-.+\.sql$/.test(name)).sort();
const summary = (applied, already) => new RegExp(`^Schema up to date: ${applied} applied, ${already} already applied\\.$`, 'm');

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 }).trim();
}

async function query(url, sql, params = []) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows;
  } finally {
    await client.end();
  }
}

async function canConnect(url) {
  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
    await client.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function startPostgres(t, { password = 'local-postgres', initFiles = [] } = {}) {
  const mounts = initFiles.flatMap((name) => ['-v', `${resolve('db', name)}:/docker-entrypoint-initdb.d/${name}:ro`]);
  const id = docker(
    'run', '-d', '--rm',
    '-e', 'POSTGRES_USER=erwin',
    '-e', `POSTGRES_PASSWORD=${password}`,
    '-e', 'POSTGRES_DB=erwin',
    '-p', '127.0.0.1::5432',
    ...mounts,
    'postgres:18',
  );
  t.after(() => docker('rm', '-f', id));
  const port = docker('port', id, '5432/tcp').split('\n')[0].split(':').pop();
  const url = `postgresql://erwin:${encodeURIComponent(password)}@127.0.0.1:${port}/erwin`;
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      docker('exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'erwin', '-d', 'erwin');
      await query(url, 'SELECT 1');
      return { id, port, url };
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await delay(250);
    }
  }
}

function runMigrate(env) {
  return spawnSync(process.execPath, ['dist/migrate.js'], {
    encoding: 'utf8',
    timeout: 120_000,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      MIGRATIONS_DIRECTORY: 'db',
      ...env,
    },
  });
}

// Runtime-only synthetic credentials for disposable Compose fixtures. They
// are never sourced from a user account, reused outside this test, or committed.
const fixtureCredential = () => 'fixture#' + randomBytes(16).toString('hex') + '@1:2/3?4%5!';
function fixtureDatabaseUrl(role) {
  return `postgresql://${role}:${encodeURIComponent(fixtureCredential())}@postgres:5432/erwin`;
}
function validProductionEnv() {
  return {
    ERWIN_DEPLOYMENT_MODE: 'production',
    POSTGRES_USER: 'erwin',
    POSTGRES_DB: 'erwin',
    POSTGRES_PASSWORD: fixtureCredential(),
    EVENT_WRITER_PASSWORD: fixtureCredential(),
    EVENT_READER_PASSWORD: fixtureCredential(),
    CONTROL_WRITER_PASSWORD: fixtureCredential(),
    MAINTENANCE_WRITER_PASSWORD: fixtureCredential(),
    MAINTENANCE_READER_PASSWORD: fixtureCredential(),
    MAINTENANCE_API_TOKEN: fixtureCredential(),
    MAINTENANCE_BACKUP_KEY: randomBytes(32).toString('base64'),
    ERWIN_SERVICE_TOKENS: JSON.stringify([
      {
        id: 'prod-cli',
        name: 'prod-cli',
        token: fixtureCredential(),
        role: 'owner',
        scopes: ['api:read', 'api:write', 'maintenance:read', 'maintenance:write', 'control:kill-switch', 'auth:admin'],
        projectKeys: null,
      },
    ]),
    AGENT_ASSIGNMENT_GITHUB_TOKEN: fixtureCredential(),
    AGENT_ASSIGNMENT_GITHUB_REPOSITORY: '35HaRRy/Project-Commander-Erwin',
    PC_ERWIN_PUBLIC_API_URL: 'https://erwin.example.com',
  };
}

test('assertProductionRuntimeConfig retires owner-level maintenance migrations in every mode', () => {
  assert.throws(
    () => assertProductionRuntimeConfig('maintenance-worker', {
      MAINTENANCE_MIGRATION_DATABASE_URL: 'postgresql://erwin:local-postgres@postgres:5432/erwin',
    }),
    /retired|migrate service/i,
  );
  assert.throws(
    () => assertProductionRuntimeConfig('maintenance-worker', {
      ERWIN_DEPLOYMENT_MODE: 'production',
      MAINTENANCE_MIGRATION_DATABASE_URL: fixtureDatabaseUrl('erwin'),
      MAINTENANCE_WRITER_PASSWORD: fixtureCredential(),
      MAINTENANCE_READER_PASSWORD: fixtureCredential(),
    }),
    /retired|migrate service/i,
  );
});

test('assertProductionRuntimeConfig rejects missing secrets, legacy defaults, and stub GitHub URLs in production', () => {
  for (const legacy of [
    'local-postgres',
    'local-event-writer',
    'local-event-reader',
    'local-control-writer',
    'local-maintenance-writer',
    'local-maintenance-reader',
    'local-maintenance-token',
    'local-erwin-service-token',
    'local-fixture-token',
  ]) {
    assert.ok(LEGACY_LOCAL_SECRETS.has(legacy), `expected ${legacy} in LEGACY_LOCAL_SECRETS`);
  }

  assert.throws(
    () => assertProductionRuntimeConfig('migrate', {
      ERWIN_DEPLOYMENT_MODE: 'production',
      MIGRATION_DATABASE_URL: 'postgresql://erwin:local-postgres@postgres:5432/erwin',
      EVENT_WRITER_PASSWORD: fixtureCredential(),
      EVENT_READER_PASSWORD: fixtureCredential(),
      CONTROL_WRITER_PASSWORD: fixtureCredential(),
      MAINTENANCE_WRITER_PASSWORD: fixtureCredential(),
      MAINTENANCE_READER_PASSWORD: fixtureCredential(),
    }),
    /legacy|default/i,
  );

  assert.throws(
    () => assertProductionRuntimeConfig('migrate', {
      ERWIN_DEPLOYMENT_MODE: 'production',
      MIGRATION_DATABASE_URL: fixtureDatabaseUrl('erwin'),
      EVENT_WRITER_PASSWORD: fixtureCredential(),
    }),
    /EVENT_READER_PASSWORD|required/i,
  );

  assert.throws(
    () => assertProductionRuntimeConfig('api', {
      ERWIN_DEPLOYMENT_MODE: 'production',
      DATABASE_URL: fixtureDatabaseUrl('control_writer'),
      ERWIN_SERVICE_TOKENS: JSON.stringify([{ id: 'x', name: 'x', token: 'local-erwin-service-token', role: 'owner', scopes: ['api:read'], projectKeys: null }]),
      AGENT_ASSIGNMENT_GITHUB_API_URL: 'https://api.github.com',
      AGENT_ASSIGNMENT_GITHUB_TOKEN: fixtureCredential(),
    }),
    /legacy|default/i,
  );

  assert.throws(
    () => assertProductionRuntimeConfig('api', {
      ERWIN_DEPLOYMENT_MODE: 'production',
      DATABASE_URL: fixtureDatabaseUrl('control_writer'),
      ERWIN_SERVICE_TOKENS: JSON.stringify([{ id: 'x', name: 'x', token: fixtureCredential(), role: 'owner', scopes: ['api:read'], projectKeys: null }]),
      AGENT_ASSIGNMENT_GITHUB_API_URL: 'http://github-stub:3000',
      AGENT_ASSIGNMENT_GITHUB_TOKEN: fixtureCredential(),
    }),
    /GitHub API URL|https|stub/i,
  );

  assert.doesNotThrow(() => assertProductionRuntimeConfig('api', {
    ERWIN_DEPLOYMENT_MODE: 'production',
    DATABASE_URL: 'postgresql://control_writer@postgres:5432/erwin',
    DATABASE_PASSWORD: fixtureCredential(),
    ERWIN_SERVICE_TOKENS: JSON.stringify([{ id: 'x', name: 'x', token: fixtureCredential(), role: 'owner', scopes: ['api:read'], projectKeys: null }]),
    AGENT_ASSIGNMENT_GITHUB_API_URL: 'https://api.github.com',
    AGENT_ASSIGNMENT_GITHUB_TOKEN: fixtureCredential(),
  }));
  const encodedFixturePassword=fixtureCredential();
  const resolved=resolveDatabaseConnectionString('postgresql://erwin@postgres:5432/erwin',encodedFixturePassword);
  assert.equal(decodeURIComponent(new URL(resolved).password),encodedFixturePassword);
});

test('fresh production migration strips embedded passwords, sets role secrets, and enforces least privilege', async (t) => {
  const prod = validProductionEnv();
  const { port, url } = await startPostgres(t, { password: prod.POSTGRES_PASSWORD });

  const missingSecrets = runMigrate({
    ERWIN_DEPLOYMENT_MODE: 'production',
    MIGRATION_DATABASE_URL: url,
  });
  assert.equal(missingSecrets.status, 1);
  assert.match(missingSecrets.stderr, /EVENT_WRITER_PASSWORD|required/i);
  assert.equal((await query(url, "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present"))[0].present, false);

  const first = runMigrate({
    ERWIN_DEPLOYMENT_MODE: 'production',
    MIGRATION_DATABASE_URL: url,
    EVENT_WRITER_PASSWORD: prod.EVENT_WRITER_PASSWORD,
    EVENT_READER_PASSWORD: prod.EVENT_READER_PASSWORD,
    CONTROL_WRITER_PASSWORD: prod.CONTROL_WRITER_PASSWORD,
    MAINTENANCE_WRITER_PASSWORD: prod.MAINTENANCE_WRITER_PASSWORD,
    MAINTENANCE_READER_PASSWORD: prod.MAINTENANCE_READER_PASSWORD,
  });
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
  assert.match(first.stdout, summary(migrationFiles.length, 0));

  for (const [role, legacyPassword, prodPassword] of [
    ['event_writer', 'local-event-writer', prod.EVENT_WRITER_PASSWORD],
    ['event_reader', 'local-event-reader', prod.EVENT_READER_PASSWORD],
    ['control_writer', 'local-control-writer', prod.CONTROL_WRITER_PASSWORD],
    ['maintenance_writer', 'local-maintenance-writer', prod.MAINTENANCE_WRITER_PASSWORD],
    ['maintenance_reader', 'local-maintenance-reader', prod.MAINTENANCE_READER_PASSWORD],
  ]) {
    assert.equal(
      await canConnect(`postgresql://${role}:${encodeURIComponent(legacyPassword)}@127.0.0.1:${port}/erwin`),
      false,
      `legacy password must not work for ${role}`,
    );
    assert.equal(
      await canConnect(`postgresql://${role}:${encodeURIComponent(prodPassword)}@127.0.0.1:${port}/erwin`),
      true,
      `production password must work for ${role}`,
    );
  }

  const privileges = await query(url, `SELECT role,
      has_schema_privilege(role, 'public', 'CREATE') AS can_create,
      has_table_privilege(role, 'public.schema_migrations', 'INSERT,UPDATE,DELETE,TRUNCATE') AS can_write_tracking,
      has_table_privilege(role, 'public.schema_migrations', 'SELECT') AS can_read_tracking
    FROM unnest(ARRAY['control_writer', 'event_reader', 'event_writer', 'maintenance_reader', 'maintenance_writer']) AS role
    ORDER BY role`);
  assert.deepEqual(privileges, [
    { role: 'control_writer', can_create: false, can_write_tracking: false, can_read_tracking: false },
    { role: 'event_reader', can_create: false, can_write_tracking: false, can_read_tracking: false },
    { role: 'event_writer', can_create: false, can_write_tracking: false, can_read_tracking: false },
    { role: 'maintenance_reader', can_create: false, can_write_tracking: false, can_read_tracking: true },
    { role: 'maintenance_writer', can_create: false, can_write_tracking: false, can_read_tracking: false },
  ]);
});

test('existing legacy database upgrades cleanly and rotates owner and application role credentials without reapplying migrations', async (t) => {
  const initdbFiles = migrationFiles.filter((name) => name < '038');
  const { port, url: legacyUrl } = await startPostgres(t, { password: 'local-postgres', initFiles: initdbFiles });
  await query(legacyUrl, `INSERT INTO lead_events VALUES
    ('UPGRADE-1', 1, 'lead/UPGRADE-1/1', gen_random_uuid(), 1, 'intake', 'started', now(), NULL, true, 'kept-across-rotation')`);
  assert.equal(await canConnect(`postgresql://event_writer:local-event-writer@127.0.0.1:${port}/erwin`), true);

  const prod = validProductionEnv();
  const rotatedOwnerUrl = `postgresql://erwin:${encodeURIComponent(prod.POSTGRES_PASSWORD)}@127.0.0.1:${port}/erwin`;

  const upgrade = runMigrate({
    ERWIN_DEPLOYMENT_MODE: 'production',
    MIGRATION_DATABASE_URL: rotatedOwnerUrl,
    MIGRATION_PREVIOUS_DATABASE_URL: legacyUrl,
    EVENT_WRITER_PASSWORD: prod.EVENT_WRITER_PASSWORD,
    EVENT_READER_PASSWORD: prod.EVENT_READER_PASSWORD,
    CONTROL_WRITER_PASSWORD: prod.CONTROL_WRITER_PASSWORD,
    MAINTENANCE_WRITER_PASSWORD: prod.MAINTENANCE_WRITER_PASSWORD,
    MAINTENANCE_READER_PASSWORD: prod.MAINTENANCE_READER_PASSWORD,
  });
  assert.equal(upgrade.status, 0, `${upgrade.stdout}\n${upgrade.stderr}`);

  assert.equal(await canConnect(legacyUrl), false, 'legacy owner password must stop working after rotation');
  assert.equal(await canConnect(rotatedOwnerUrl), true, 'rotated owner password must work');
  assert.equal(await canConnect(`postgresql://event_writer:local-event-writer@127.0.0.1:${port}/erwin`), false);
  assert.equal(await canConnect(`postgresql://event_writer:${encodeURIComponent(prod.EVENT_WRITER_PASSWORD)}@127.0.0.1:${port}/erwin`), true);
  assert.equal(await canConnect(`postgresql://control_writer:local-control-writer@127.0.0.1:${port}/erwin`), false);
  assert.equal(await canConnect(`postgresql://control_writer:${encodeURIComponent(prod.CONTROL_WRITER_PASSWORD)}@127.0.0.1:${port}/erwin`), true);
  assert.equal(await canConnect(`postgresql://maintenance_writer:${encodeURIComponent(prod.MAINTENANCE_WRITER_PASSWORD)}@127.0.0.1:${port}/erwin`), true);
  assert.equal(await canConnect(`postgresql://maintenance_reader:${encodeURIComponent(prod.MAINTENANCE_READER_PASSWORD)}@127.0.0.1:${port}/erwin`), true);

  assert.deepEqual(
    await query(rotatedOwnerUrl, "SELECT jira_key, detail FROM lead_events WHERE jira_key = 'UPGRADE-1'"),
    [{ jira_key: 'UPGRADE-1', detail: 'kept-across-rotation' }],
  );

  const beforeRestart = await query(rotatedOwnerUrl, 'SELECT filename, checksum, applied_at FROM schema_migrations ORDER BY filename');
  const restart = runMigrate({
    ERWIN_DEPLOYMENT_MODE: 'production',
    MIGRATION_DATABASE_URL: rotatedOwnerUrl,
    EVENT_WRITER_PASSWORD: prod.EVENT_WRITER_PASSWORD,
    EVENT_READER_PASSWORD: prod.EVENT_READER_PASSWORD,
    CONTROL_WRITER_PASSWORD: prod.CONTROL_WRITER_PASSWORD,
    MAINTENANCE_WRITER_PASSWORD: prod.MAINTENANCE_WRITER_PASSWORD,
    MAINTENANCE_READER_PASSWORD: prod.MAINTENANCE_READER_PASSWORD,
  });
  assert.equal(restart.status, 0, `${restart.stdout}\n${restart.stderr}`);
  assert.match(restart.stdout, summary(0, migrationFiles.length));
  assert.deepEqual(
    await query(rotatedOwnerUrl, 'SELECT filename, checksum, applied_at FROM schema_migrations ORDER BY filename'),
    beforeRestart,
  );
});

test('compose.production.yaml rejects missing secrets and isolates production services from test stubs', () => {
  const missing = spawnSync('docker', ['compose', '-f', 'compose.production.yaml', 'config'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  assert.notEqual(missing.status, 0, 'compose.production.yaml must fail when required secrets are missing');
  assert.match(missing.stderr, /POSTGRES_PASSWORD|EVENT_WRITER_PASSWORD|required/i);

  const rendered = execFileSync(
    'docker',
    ['compose', '-f', 'compose.production.yaml', 'config', '--format', 'json'],
    {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...validProductionEnv() },
    },
  );
  const config = JSON.parse(rendered);

  assert.equal(config.name, 'pc-erwin-production', 'production compose must use a dedicated project name isolated from local volumes');
  assert.equal(config.services['github-stub'], undefined, 'production compose must not define github-stub');
  assert.equal(config.services.api.depends_on?.['github-stub'], undefined, 'production api must not depend on github-stub');
  assert.equal(config.services.api.environment.AGENT_ASSIGNMENT_GITHUB_API_URL, 'https://api.github.com');
  assert.equal(config.services.worker.environment.IMPLEMENTATION_GITHUB_API_URL, 'https://api.github.com');
  assert.match(config.services.temporal.image, /^temporalio\/server:/);
  assert.equal(
    config.services['temporal-schema-setup'].depends_on?.migrate?.condition,
    'service_completed_successfully',
    'temporal-schema-setup must wait for migrate to finish rotating owner credentials',
  );
  assert.equal(config.services['maintenance-worker'].environment.MAINTENANCE_MIGRATION_DATABASE_URL, undefined);
  assert.equal(config.services['maintenance-worker'].environment.MAINTENANCE_MIGRATION_PATH, undefined);

  for (const name of ['postgres', 'temporal', 'worker', 'api', 'maintenance-worker', 'maintenance-api', 'n8n']) {
    assert.equal(config.services[name].restart, 'unless-stopped', `${name} must have restart: unless-stopped`);
  }
  for (const name of ['migrate', 'temporal-schema-setup', 'temporal-namespace-setup']) {
    assert.equal(config.services[name].restart, 'no', `${name} must be a one-shot job with restart: no`);
  }
});

test('CI compose.yaml hardens service restarts and removes owner-level maintenance migration', () => {
  const rendered = execFileSync('docker', ['compose', '-f', 'compose.yaml', 'config', '--format', 'json'], {
    encoding: 'utf8',
  });
  const config = JSON.parse(rendered);

  assert.equal(config.services['maintenance-worker'].environment.MAINTENANCE_MIGRATION_DATABASE_URL, undefined);
  assert.equal(config.services['maintenance-worker'].environment.MAINTENANCE_MIGRATION_PATH, undefined);
  for (const name of ['postgres', 'temporal', 'worker', 'api', 'maintenance-worker', 'maintenance-api', 'n8n']) {
    assert.equal(config.services[name].restart, 'unless-stopped', `${name} must have restart: unless-stopped`);
  }
  assert.equal(config.services.migrate.restart, 'no');
});

test('compose.production.yaml boots fresh, rejects legacy tokens, and restarts without reapplying migrations', async (t) => {
  const project = `erwin-prod-test-${process.pid}`;
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    ...validProductionEnv(),
    ERWIN_API_BIND: '127.0.0.1:13000',
    ERWIN_MAINTENANCE_API_BIND: '127.0.0.1:13001',
    ERWIN_N8N_BIND: '127.0.0.1:15678',
  };
  const prodCompose = (...args) => execFileSync(
    'docker',
    ['compose', '-p', project, '-f', 'compose.production.yaml', ...args],
    { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 240_000 },
  ).trim();

  t.after(() => {
    try {
      prodCompose('down', '--volumes', '--remove-orphans');
    } catch {
      // Best-effort cleanup.
    }
  });

  prodCompose('up', '--build', '--wait');

  const apiHealth = await fetch('http://127.0.0.1:13000/health', { signal: AbortSignal.timeout(5_000) });
  assert.equal(apiHealth.status, 200);
  assert.equal(apiHealth.headers.get('x-content-type-options'), 'nosniff');
  const syntheticEdit = JSON.stringify({
    webhookEvent: 'jira:issue_updated', issue: { key: 'TEST-123', fields: { customfield_10001: 1, description: 'new' } },
    changelog: { id: 'forged-edit', items: [{ field: 'description', fromString: 'old', toString: 'new' }] },
  });
  const emptySecretSignature = 'sha256=' + createHmac('sha256', '').update(syntheticEdit).digest('hex');
  for (const signature of [undefined, emptySecretSignature]) {
    const forged = await fetch('http://127.0.0.1:13000/webhooks/jira', {
      method: 'POST', body: syntheticEdit, signal: AbortSignal.timeout(5_000),
      headers: { 'content-type': 'application/json', ...(signature ? { 'x-hub-signature': signature } : {}) },
    });
    assert.equal(forged.status, 401, 'missing production Jira secret cannot enable unsigned or empty-key webhooks');
  }
  const fakeEdit = await fetch('http://127.0.0.1:13000/tasks/TEST-123/jira-edits', {
    method: 'POST', body: syntheticEdit, signal: AbortSignal.timeout(5_000),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${JSON.parse(env.ERWIN_SERVICE_TOKENS)[0].token}` },
  });
  assert.equal(fakeEdit.status, 401, 'even authenticated production API callers cannot submit unsigned Jira edits');
  const spoofedTransport = await fetch('http://127.0.0.1:13000/dashboard/', {
    headers: { 'x-forwarded-proto': 'https' }, signal: AbortSignal.timeout(5_000),
  });
  assert.equal(spoofedTransport.status, 200);
  assert.equal(spoofedTransport.headers.get('strict-transport-security'), null);
  assert.equal(spoofedTransport.headers.get('x-frame-options'), 'DENY');
  assert.match(spoofedTransport.headers.get('content-security-policy'), /frame-ancestors 'none'/);


  const legacyMaint = await fetch('http://127.0.0.1:13001/maintenance/health', {
    signal: AbortSignal.timeout(5_000),
    headers: { authorization: 'Bearer local-maintenance-token' },
  });
  assert.equal(legacyMaint.status, 401);

  const prodMaint = await fetch('http://127.0.0.1:13001/maintenance/health', {
    signal: AbortSignal.timeout(5_000),
    headers: { authorization: `Bearer ${env.MAINTENANCE_API_TOKEN}` },
  });
  assert.equal(prodMaint.status, 200);

  const firstTimestamps = prodCompose(
    'exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin',
    '-v', 'ON_ERROR_STOP=1', '-Atc',
    'SELECT filename || \'=\' || applied_at FROM schema_migrations ORDER BY filename',
  );
  assert.equal(firstTimestamps.split('\n').filter(Boolean).length, migrationFiles.length);

  prodCompose('down');
  prodCompose('up', '--wait');

  const migrateLogs = prodCompose('logs', '--no-color', '--no-log-prefix', 'migrate');
  assert.match(migrateLogs, summary(0, migrationFiles.length));

  const secondTimestamps = prodCompose(
    'exec', '-T', 'postgres', 'psql', '-U', 'erwin', '-d', 'erwin',
    '-v', 'ON_ERROR_STOP=1', '-Atc',
    'SELECT filename || \'=\' || applied_at FROM schema_migrations ORDER BY filename',
  );
  assert.equal(secondTimestamps, firstTimestamps);
});
