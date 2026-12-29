import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFile, cp, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

const migrationFiles = (await readdir('db')).filter((name) => /^\d{3}-.+\.sql$/.test(name)).sort();
/** Safe to re-run, so a legacy volume runs it once more instead of recording it. */
const rerunOnLegacy = '014-agent-assignments.sql';

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const summary = (applied, already) => new RegExp(`^Schema up to date: ${applied} applied, ${already} already applied\\.$`, 'm');
const applying = (name) => new RegExp(`^Applying ${escape(name)}$`, 'm');

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 }).trim();
}

/** Starts a throwaway PostgreSQL 18 cluster, optionally initialized the way Compose used to. */
async function startPostgres(t, initFiles = []) {
  const mounts = initFiles.flatMap((name) => ['-v', `${resolve('db', name)}:/docker-entrypoint-initdb.d/${name}:ro`]);
  const id = docker('run', '-d', '--rm', '-e', 'POSTGRES_USER=erwin', '-e', 'POSTGRES_PASSWORD=local-postgres',
    '-e', 'POSTGRES_DB=erwin', '-p', '127.0.0.1::5432', ...mounts, 'postgres:18');
  t.after(() => docker('rm', '-f', id));
  const port = docker('port', id, '5432/tcp').split('\n')[0].split(':').pop();
  const url = `postgresql://erwin:local-postgres@127.0.0.1:${port}/erwin`;
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      // The image only listens on TCP once initialization scripts have finished.
      docker('exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'erwin', '-d', 'erwin');
      await query(url, 'SELECT 1');
      return url;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await delay(250);
    }
  }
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

async function queryAs(url, role, sql) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(`SET ROLE ${role}`);
    return (await client.query(sql)).rows;
  } finally {
    await client.end();
  }
}

function migrate(url, directory = 'db') {
  return spawnSync(process.execPath, ['dist/migrate.js'], {
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, MIGRATION_DATABASE_URL: url, MIGRATIONS_DIRECTORY: directory },
  });
}

function assertSucceeded(result) {
  assert.equal(result.status, 0, `migrate failed:\n${result.stdout}\n${result.stderr}`);
}

const recorded = (url) => query(url, 'SELECT filename, checksum, applied_at FROM schema_migrations ORDER BY filename');

async function migrationCopy(t) {
  const directory = await mkdtemp(join(tmpdir(), 'erwin-migrations-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp('db', directory, { recursive: true });
  return directory;
}

test('a fresh volume applies every migration once and repeated runs change nothing', async (t) => {
  const url = await startPostgres(t);
  const first = migrate(url);
  assertSucceeded(first);
  assert.match(first.stdout, summary(migrationFiles.length, 0));

  const rows = await recorded(url);
  assert.deepEqual(rows.map((row) => row.filename), migrationFiles);
  for (const row of rows) assert.match(row.checksum, /^[0-9a-f]{64}$/);
  assert.equal((await query(url, "SELECT to_regclass('public.agent_task_proposals') IS NOT NULL AS present"))[0].present, true);

  const second = migrate(url);
  assertSucceeded(second);
  assert.match(second.stdout, summary(0, migrationFiles.length));
  assert.deepEqual(await recorded(url), rows);

  const privileges = await query(url, `SELECT role,
      has_schema_privilege(role, 'public', 'CREATE') AS can_create,
      has_table_privilege(role, 'public.schema_migrations', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS can_touch_tracking
    FROM unnest(ARRAY['event_writer', 'event_reader']) AS role ORDER BY role`);
  assert.deepEqual(privileges, [
    { role: 'event_reader', can_create: false, can_touch_tracking: false },
    { role: 'event_writer', can_create: false, can_touch_tracking: false },
  ]);
});

/** Volumes set up through initdb predate automated migrations, so they never received a later file. */
const initdbFiles = migrationFiles.filter((name) => name < '038');
const without = (...names) => initdbFiles.filter((name) => !names.includes(name));
/** Safe to re-run. They skip the maintenance role grants when 010 has not created the roles yet. */
const grantsMaintenanceRoles = ['031-memory-consolidation.sql', '036-role-scorecards.sql', '037-jira-reconciliation.sql'];
for (const [label, initFiles] of [
  ['only earlier migrations', migrationFiles.filter((name) => name < '010')],
  ['every migration the previous Compose files mounted', initdbFiles],
  ['only the migrations the previous default Compose file mounted',
    without('010-maintenance-backup-retention.sql', '018-acceptance-tests.sql')],
  ['no overlay, run recovery or Jira reconciliation migrations', without('013-project-lifecycle.sql',
    '016-task-scheduling.sql', '018-acceptance-tests.sql', '025-run-recovery-jira-edits.sql',
    '037-jira-reconciliation.sql')],
  // The maintenance worker applied 010 to existing volumes at startup, including ones that never got 005.
  ['the maintenance migration but not the duration migration',
    migrationFiles.filter((name) => name < '011' && name !== '005-lead-event-duration.sql')],
]) {
  test(`an existing initdb volume with ${label} upgrades without data loss`, async (t) => {
    const url = await startPostgres(t, initFiles);
    await query(url, `INSERT INTO lead_events VALUES
      ('LEGACY-1', 1, 'lead/LEGACY-1/1', gen_random_uuid(), 1, 'intake', 'started', now(), NULL, true, 'kept')`);

    const result = migrate(url);
    assertSucceeded(result);
    const rerun = [rerunOnLegacy, ...(initFiles.includes('010-maintenance-backup-retention.sql') ? [] : grantsMaintenanceRoles)];
    const pending = migrationFiles.filter((name) => !initFiles.includes(name) || rerun.includes(name));
    const recordedAsApplied = initFiles.filter((name) => !rerun.includes(name));
    assert.match(result.stdout, summary(pending.length, recordedAsApplied.length));
    for (const name of pending) assert.match(result.stdout, applying(name));
    for (const name of recordedAsApplied) assert.doesNotMatch(result.stdout, applying(name));

    assert.deepEqual((await recorded(url)).map((row) => row.filename), migrationFiles);
    assert.deepEqual(await query(url, 'SELECT jira_key, detail FROM lead_events'), [{ jira_key: 'LEGACY-1', detail: 'kept' }]);
    assert.equal((await query(url, "SELECT to_regclass('public.merge_queue_runs') IS NOT NULL AS present"))[0].present, true);
    assert.deepEqual(await query(url, `SELECT data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'lead_events' AND column_name = 'duration_ms'`), [{ data_type: 'bigint' }]);
    assert.deepEqual(await queryAs(url, 'event_reader', 'SELECT jira_key FROM lead_events_with_archive'), [{ jira_key: 'LEGACY-1' }]);
    assert.deepEqual(await query(url, `SELECT name FROM unnest(ARRAY[
        'memory_consolidation_runs', 'role_scorecards', 'jira_reconciliation_runs', 'run_workflow_versions']) AS name
      WHERE NOT has_table_privilege('maintenance_writer', 'public.' || name, 'SELECT')
        OR NOT has_table_privilege('maintenance_writer', 'public.' || name, 'INSERT')`), []);

    const again = migrate(url);
    assertSucceeded(again);
    assert.match(again.stdout, summary(0, migrationFiles.length));
  });
}

test('a failed migration stops the run and leaves nothing of itself behind', async (t) => {
  const url = await startPostgres(t);
  const directory = await migrationCopy(t);
  await writeFile(join(directory, '900-broken.sql'), 'CREATE TABLE half_done (id integer);\nSELECT * FROM missing_table;\n');
  await writeFile(join(directory, '901-after.sql'), 'CREATE TABLE after_broken (id integer);\n');

  const result = migrate(url, directory);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Migration 900-broken\.sql failed: relation "missing_table" does not exist/);
  assert.deepEqual((await recorded(url)).map((row) => row.filename), migrationFiles);
  assert.deepEqual(await query(url, `SELECT to_regclass('public.half_done') AS half_done,
    to_regclass('public.after_broken') AS after_broken`), [{ half_done: null, after_broken: null }]);
});

test('a modified applied migration fails before anything new runs', async (t) => {
  const url = await startPostgres(t);
  assertSucceeded(migrate(url));
  const directory = await migrationCopy(t);
  await appendFile(join(directory, '004-human-decisions.sql'), '\n-- edited after it was applied\n');
  await writeFile(join(directory, '900-new.sql'), 'CREATE TABLE new_after_edit (id integer);\n');

  const result = migrate(url, directory);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Applied migration 004-human-decisions\.sql was modified/);
  assert.equal((await query(url, "SELECT to_regclass('public.new_after_edit') AS present"))[0].present, null);
  assert.equal((await recorded(url)).length, migrationFiles.length);
});

test('an applied migration missing from the directory fails before anything new runs', async (t) => {
  const url = await startPostgres(t);
  assertSucceeded(migrate(url));
  const directory = await migrationCopy(t);
  await rm(join(directory, '022-agent-task-proposals.sql'));

  const result = migrate(url, directory);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Applied migration 022-agent-task-proposals\.sql is missing/);
});

test('a new database in a cluster that already has the application roles migrates cleanly', async (t) => {
  const url = await startPostgres(t);
  assertSucceeded(migrate(url));
  await query(url, 'CREATE DATABASE erwin_recreated');
  const recreated = url.replace(/\/erwin$/, '/erwin_recreated');
  const result = migrate(recreated);
  assertSucceeded(result);
  assert.match(result.stdout, summary(migrationFiles.length, 0));
});

test('misnamed files and explicit transaction control are rejected before anything runs', async (t) => {
  const url = await startPostgres(t);
  for (const [name, sql, message] of [
    ['23-misnamed.sql', 'SELECT 1;\n', /Rename 23-misnamed\.sql to the NNN-name\.sql pattern/],
    ['900-own-transaction.sql', 'BEGIN;\nCREATE TABLE own (id integer);\nCOMMIT;\n', /900-own-transaction\.sql contains "BEGIN;"/],
  ]) {
    const directory = await migrationCopy(t);
    await writeFile(join(directory, name), sql);
    const result = migrate(url, directory);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.equal((await query(url, "SELECT to_regclass('public.schema_migrations') AS present"))[0].present, null);
  }
});
