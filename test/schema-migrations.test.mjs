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
async function startPostgres(t, initFiles = [], beforeStop) {
  const mounts = initFiles.flatMap((name) => ['-v', `${resolve('db', name)}:/docker-entrypoint-initdb.d/${name}:ro`]);
  const id = docker('run', '-d', '--rm', '-e', 'POSTGRES_USER=erwin', '-e', 'POSTGRES_PASSWORD=local-postgres',
    '-e', 'POSTGRES_DB=erwin', '-p', '127.0.0.1::5432', ...mounts, 'postgres:18');
  t.after(async () => {
    try { await beforeStop?.(); } finally { docker('rm', '-f', id); }
  });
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

test('registered Project ceilings govern Task creation and survive reconciliation races', async (t) => {
  let pool;
  const url = await startPostgres(t, [], () => pool?.end());
  assertSucceeded(migrate(url));
  pool = new pg.Pool({ connectionString: url, options: '-c role=control_writer' });
  const { pgProjectLifecycleStore } = await import('../dist/project-store.js');
  const { pgSharedBudgetStore } = await import('../dist/shared-budget-store.js');
  const { pgBudgetStore } = await import('../dist/budget-store.js');
  const projects = pgProjectLifecycleStore(pool);
  const budgets = pgSharedBudgetStore(pool);
  const settings = {
    repository: 'example/budget',
    jira: { baseUrl: 'https://example.atlassian.net', projectKey: 'LIMIT' },
    confidential: true, permittedProviders: ['anthropic'],
    budget: { monthlyUsd: 31.25, perTaskUsd: 2 },
    deploy: { enabled: false, target: null },
    operations: { workspaceRoot: '/tmp/limit', credentialNamespace: 'limit' },
  };
  const globalAccountId = 'global:simulation';
  const projectAccountId = 'project:LIMIT';
  const reserve = (n, estimatedCostMicros) => budgets.reserveStep({
    jiraKey: 'LIMIT-' + n, run: 1, stepNumber: 1, step: 'intake',
    globalAccountId, projectAccountId, estimatedCostMicros,
  });
  const accounts = () => query(url, 'SELECT * FROM budget_accounts ORDER BY account_id');
  await budgets.configureAccount({ accountId: globalAccountId, scope: 'global', ceilingMicros: 140_000_000 });
  await projects.beginOnboarding(settings);
  assert.equal((await accounts())[1]?.ceiling_micros, '31250000');
  assert.equal((await reserve(1, 2_000_001)).status, 'approval-required');

  const spent = await reserve(2, 500_000);
  await budgets.settleReservation({ reservationId: spent.reservation.reservationId, actualCostMicros: 400_000 });
  const active = await reserve(3, 1_500_000);
  await projects.beginOnboarding({ ...settings, budget: { monthlyUsd: 20, perTaskUsd: 1 } });
  assert.equal((await accounts())[1].ceiling_micros, '20000000');
  assert.equal((await accounts())[4].ceiling_micros, '1000000');

  // Recreate an unreviewed installation with a manual monthly limit and Task override.
  await query(url, "UPDATE budget_accounts SET task_default_micros = NULL, ceiling_micros = 8000000 WHERE scope = 'project'");
  await query(url, "UPDATE budget_accounts SET ceiling_micros = 700000 WHERE account_id = 'task:LIMIT-2'");
  const before = await accounts();
  assertSucceeded(migrate(url));
  await projects.beginOnboarding({ ...settings, budget: { monthlyUsd: 20, perTaskUsd: 1 } });
  const { reconcileProjectBudget } = await import('../dist/project-store.js');
  const review = (decision) => reconcileProjectBudget(pool, 'LIMIT', decision);
  const report = await review();
  assert.equal(report.current.monthlyMicros, 8_000_000);
  assert.equal(report.current.perTaskMicros, 10_000_000);
  assert.deepEqual(report.differingTasks, [{ accountId: 'task:LIMIT-2', ceilingMicros: 700_000 }]);
  const keep = { choice: 'keep', revision: report.revision };
  await review(keep);
  await review(keep);
  assert.deepEqual(await accounts(), before);
  const kept = await review();
  assert.equal(kept.status, 'kept');
  assert.notEqual(kept.revision, report.revision);

  const manual = await pool.connect();
  try {
    await manual.query('BEGIN');
    await manual.query("UPDATE budget_accounts SET ceiling_micros = 9000000 WHERE scope = 'project'");
    const pending = review({ choice: 'registered', revision: kept.revision });
    await manual.query('COMMIT');
    await assert.rejects(pending, /stale/i);
  } finally {
    manual.release();
  }
  const decision = { choice: 'registered', revision: (await review()).revision };
  await Promise.all([review(decision), review(decision)]);
  const after = await accounts();
  assert.deepEqual(after[0], before[0]);
  for (const [i, row] of after.entries()) {
    if (!i) continue;
    assert.deepEqual(row, {
      ...before[i],
      ceiling_micros: i === 1 ? '20000000' : '1000000',
      task_default_micros: i === 1 ? '1000000' : null,
    });
  }
  assert.equal((await reserve(4, 1_000_001)).status, 'approval-required');
  await budgets.settleReservation({ reservationId: active.reservation.reservationId, actualCostMicros: 1_200_000 });
  assert.equal((await accounts())[1].spent_micros, '1600000');
  assert.equal((await accounts())[1].reserved_micros, '0');

  const [, concurrent] = await Promise.all([
    projects.beginOnboarding({ ...settings, budget: { monthlyUsd: 25, perTaskUsd: 0.5 } }),
    reserve(5, 200_000),
  ]);
  assert.equal(concurrent.status, 'reserved');
  const latest = await accounts();
  assert.equal(latest.find(row => row.account_id === 'task:LIMIT-5').ceiling_micros, '500000');
  assert.equal(latest[1].reserved_micros, '200000');
  assert.equal((await reserve(6, 500_001)).status, 'approval-required');
  const step = (stepNumber, estimatedCostMicros) => budgets.reserveStep({
    jiraKey: 'LIMIT-7', run: 1, stepNumber, step: 'intake', taskCeilingMicros: 500_000,
    globalAccountId, projectAccountId, estimatedCostMicros,
  });
  assert.equal((await step(1, 100_000)).status, 'reserved');
  await projects.beginOnboarding(settings);
  assert.equal((await step(1, 100_000)).duplicate, true);
  assert.equal((await step(2, 100_000)).status, 'reserved');
  // The explicit Task ceiling is a creation input, not another Run budget.
  // The operator approved a new live base of 2M; stale Run inputs cannot create
  // an extra approval on top of the live limit, and higher inputs cannot raise it.
  assert.equal((await step(3, 300_001)).status, 'reserved');
  const budgetStore = pgBudgetStore(pool);
  const snapshot = () => budgetStore.readTaskBudget('LIMIT-7');
  assert.equal((await snapshot()).task.effectiveCeilingMicros, 2_000_000);
  const approval = await step(4, 1_700_000);
  assert.equal(approval.status, 'approval-required');
  assert.equal(approval.requiredIncreaseMicros, 200_001);
  await budgetStore.recordTaskBudgetDecision({ jiraKey: 'LIMIT-7', run: 1, stepNumber: 4,
    actor: 'operator', action: 'approve-increase', increaseMicros: approval.requiredIncreaseMicros,
    budget: { globalAccountId, projectAccountId, taskCeilingMicros: 500_000 },
  });
  assert.equal((await snapshot()).task.effectiveCeilingMicros, 2_200_001);
  assert.equal((await step(4, 1_700_000)).status, 'reserved');
  await projects.beginOnboarding({ ...settings, budget: { monthlyUsd: 20, perTaskUsd: 1 } });
  const largerInput = await budgets.reserveStep({ jiraKey: 'LIMIT-7', run: 2, stepNumber: 1,
    step: 'intake', taskCeilingMicros: 9_000_000, globalAccountId, projectAccountId, estimatedCostMicros: 1 });
  assert.equal(largerInput.status, 'approval-required');
  assert.equal(largerInput.requiredIncreaseMicros, 1_000_001);
  assert.equal((await snapshot()).task.effectiveCeilingMicros, 1_200_001);
  const newTask = await budgets.reserveStep({ jiraKey: 'LIMIT-8', run: 1, stepNumber: 1,
    step: 'intake', taskCeilingMicros: 100_000, globalAccountId, projectAccountId, estimatedCostMicros: 100_001 });
  assert.equal(newTask.status, 'approval-required');
  assert.equal(newTask.requiredIncreaseMicros, 1);
  const guarded = (stepNumber, budget, estimatedCostMicros) => budgetStore.reserveStep({
    run: { jiraKey: 'LIMIT-7', run: 3, workflowId: 'lead/LIMIT-7/3', executionId: 'test' },
    step: 'intake', stepNumber, estimatedCostMicros, budget: { globalAccountId, projectAccountId, ...budget },
  });
  const parentGuard = await guarded(1, { projectCeilingMicros: 1 }, 0);
  assert.equal(parentGuard.status, 'blocked');
  assert.equal(parentGuard.blockedScope, 'project');
  const stepGuard = await guarded(2, { stepCeilingMicros: 1 }, 2);
  assert.equal(stepGuard.status, 'blocked');
  assert.equal(stepGuard.blockedScope, 'step');

});

test('budget CLI reviews legacy Projects individually before installing registered limits', async (t) => {
  const url = await startPostgres(t);
  const directory = await migrationCopy(t);
  await rm(join(directory, '045-project-budget-limits.sql'));
  assertSucceeded(migrate(url, directory));
  for (const key of ['ONE', 'TWO']) {
    const settings = {
      repository: 'example/' + key,
      jira: { baseUrl: 'https://example.atlassian.net', projectKey: key },
      confidential: true, permittedProviders: ['anthropic'],
      budget: { monthlyUsd: 40, perTaskUsd: 3 },
      deploy: { enabled: false, target: null },
      operations: { workspaceRoot: '/tmp/' + key, credentialNamespace: key.toLowerCase() },
    };
    await query(url, `INSERT INTO project_lifecycle
      (project_key, repository, lifecycle_status, intake_enabled, settings, workspace_root, credential_namespace)
      VALUES ($1, $2, 'ready', true, $3, $4, $5)`,
    [key, settings.repository, settings, settings.operations.workspaceRoot, settings.operations.credentialNamespace]);
  }
  await query(url, `INSERT INTO budget_accounts
    (account_id, scope, parent_account_id, initial_ceiling_micros, ceiling_micros)
    VALUES ('global:simulation', 'global', NULL, 90000000, 90000000),
           ('project:ONE', 'project', 'global:simulation', 80000000, 5000000)`);
  assertSucceeded(migrate(url));
  assertSucceeded(migrate(url));
  function cli(...args) {
    return spawnSync(process.execPath, ['dist/project-lifecycle-command.js', 'budgets', ...args], {
      encoding: 'utf8', timeout: 20_000,
      env: { ...process.env, PROJECT_LIFECYCLE_DATABASE_URL: url, PGOPTIONS: '-c role=control_writer' },
    });
  }
  const report = cli();
  assert.equal(report.status, 0, report.stderr);
  const [one, two] = report.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(one.current.monthlyMicros, 5_000_000);
  assert.equal(two.current, null);
  const { pgProjectLifecycleStore } = await import('../dist/project-store.js');
  const pool = new pg.Pool({ connectionString: url, options: '-c role=control_writer' });
  try {
    const projects = pgProjectLifecycleStore(pool);
    const twoSettings = (await query(url, "SELECT settings FROM project_lifecycle WHERE project_key = 'TWO'"))[0].settings;
    await projects.beginOnboarding(twoSettings);
    assert.equal(JSON.parse(cli('TWO').stdout).current, null);
    await query(url, "UPDATE project_lifecycle SET settings = jsonb_set(settings, '{budget,monthlyUsd}', '31.2500005') WHERE project_key = 'ONE'");
    const legacy = cli();
    assert.equal(legacy.status, 0, legacy.stderr);
    const [invalid, remaining] = legacy.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(invalid.status, 'invalid-registered');
    assert.equal(invalid.registered.monthlyMicros, null);
    assert.equal(invalid.registered.originalUsd.monthlyUsd, 31.2500005);
    assert.equal(remaining.projectKey, 'TWO');
    assert.equal(cli('ONE', 'registered', invalid.revision).status, 2);
    const corrected = (await query(url, "SELECT settings FROM project_lifecycle WHERE project_key = 'ONE'"))[0].settings;
    await projects.beginOnboarding({ ...corrected, budget: { monthlyUsd: 40, perTaskUsd: 3 } });
    assert.equal(JSON.parse(cli('ONE').stdout).current.monthlyMicros, 5_000_000);
  } finally { await pool.end(); }
  assert.equal(cli('ONE', 'registered').status, 2);
  assert.equal(cli('ONE', 'registered', two.revision).status, 2);
  assert.equal(cli('TWO', 'registered', two.revision).status, 0);
  assert.equal(JSON.parse(cli('TWO').stdout).status, 'synchronized');
  assert.equal(JSON.parse(cli('ONE').stdout).current.monthlyMicros, 5_000_000);
});

test('versioned Apps overlays stay restrictive and transactional across projects, budgets and child admission', async (t) => {
  let pool, second, worker;
  const url = await startPostgres(t, [], async () => {
    await Promise.all([pool?.end(), second?.end(), worker?.end()]);
  });
  assertSucceeded(migrate(url));
  pool = new pg.Pool({connectionString:url, options:'-c role=control_writer'});
  second = new pg.Pool({connectionString:url, options:'-c role=control_writer'});
  worker = new pg.Pool({connectionString:url, options:'-c role=event_writer'});
  const { pgAppsDefaultsStore } = await import('../dist/apps-defaults-store.js');
  const { pgProjectLifecycleStore } = await import('../dist/project-store.js');
  const { pgSharedBudgetStore } = await import('../dist/shared-budget-store.js');
  const { pgBudgetStore } = await import('../dist/budget-store.js');
  const { pgSubagentExecutionStore } = await import('../dist/subagent-execution-store.js');
  const { pgTaskSchedulerStore } = await import('../dist/task-scheduler-store.js');
  const { buildSubagentExecutionSchedule, groupSubtasks } = await import('../dist/subagent-execution.js');
  const projects = pgProjectLifecycleStore(pool);
  const defaults = pgAppsDefaultsStore(pool);
  const other = pgAppsDefaultsStore(second);
  for (const projectKey of ['ALPHA','BETA']) {
    await projects.beginOnboarding({
      repository:'example/' + projectKey.toLowerCase(),
      jira:{baseUrl:'https://example.atlassian.net',projectKey},
      confidential:true, permittedProviders:['anthropic'],
      budget:{monthlyUsd:30,perTaskUsd:2}, deploy:{enabled:false,target:null},
      operations:{workspaceRoot:'/tmp/' + projectKey.toLowerCase(),credentialNamespace:projectKey.toLowerCase()},
    });
  }
  const apply = async (scope, candidate) => defaults.apply(scope, candidate, {
    revision:(await defaults.preview(scope,candidate,'fixture-admin')).revision, confirmed:true, actor:'fixture-admin',
  });
  const original = await apply('', {policy:{monthlyBudgetMicros:1_000_000,taskBudgetMicros:500_000,projectWip:1,maxChildren:3,childConcurrency:1}});
  assert.deepEqual(original.impacts.map(i=>i.scopeKey), ['', 'ALPHA', 'BETA']);
  await apply('ALPHA', {policy:{projectWip:5,taskBudgetMicros:100_000,maxChildren:7}});
  assert.equal((await defaults.read('ALPHA')).effective.projectWip.value,1);
  assert.equal((await defaults.read('ALPHA')).effective.taskBudgetMicros.value,100_000);
  assert.equal((await defaults.read('BETA')).effective.taskBudgetMicros.value,500_000);
  const stale = await defaults.preview('ALPHA',{policy:{projectWip:0}},'fixture-admin');
  await apply('', {policy:{monthlyBudgetMicros:1_000_000,taskBudgetMicros:500_000,projectWip:2,maxChildren:3,childConcurrency:1}});
  await assert.rejects(() => defaults.apply('ALPHA',{policy:{projectWip:0}},{revision:stale.revision,confirmed:true,actor:'fixture-admin'}),/Preview the current impact/);
  const candidate = {policy:{projectWip:0}};
  const revision = (await defaults.preview('ALPHA',candidate,'fixture-admin')).revision;
  await assert.rejects(() => defaults.apply('ALPHA', candidate, {revision,confirmed:true,actor:'different-admin'}),/Preview the current impact/);
  const contenders = await Promise.allSettled([defaults,other].map(store=>store.apply('ALPHA',candidate,{revision,confirmed:true,actor:'fixture-admin'})));
  assert.equal(contenders.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(contenders.filter(r=>r.status==='rejected' && r.reason.statusCode===409).length,1);
  const history = (await defaults.read('ALPHA')).history;
  assert.equal(history.length,2);
  await assert.rejects(() => defaults.preview('ALPHA',{restoreVersion:history[1].revision},'fixture-admin'),/active zero cap/);
  await assert.rejects(() => defaults.preview('ALPHA',{restoreDefaults:true},'fixture-admin'),/active zero cap/);
  await assert.rejects(() => defaults.preview('ALPHA',{restoreVersion:original.version.revision},'fixture-admin'),/not found/);
  await apply('ALPHA',{policy:{taskBudgetMicros:100_000,projectWip:1}});
  const restored = await apply('',{restoreVersion:original.version.revision});
  assert.equal(restored.version.restoredFrom, original.version.revision);
  assert.equal((await defaults.read('BETA')).effective.projectWip.value,1);
  for (const projectKey of ['ALPHA','BETA']) await projects.completeOnboarding(projectKey,{
    status:'ready',intakeEnabled:true,onboardingPr:null,readiness:{canAcceptWork:true},
  });
  const scheduler = pgTaskSchedulerStore(pool);
  await scheduler.configureLimit({scope:'global',limit:4,actor:'fixture'});
  await scheduler.configureLimit({scope:'project',limit:3,actor:'fixture'});
  await scheduler.configureLimit({scope:'project',key:'ALPHA',limit:3,actor:'fixture'});
  for (const jiraKey of ['ALPHA-100','ALPHA-101','BETA-100','BETA-101']) {
    await scheduler.enqueue({jiraKey,run:1,projectKey:jiraKey.split('-')[0],priority:'high',
      readyAt:'2026-01-01T00:00:00Z',plannedFiles:[jiraKey + '/x.ts'],
      payload:{dispatch:{type:'simulated',input:{jiraKey,run:1}}}});
  }
  await query(url,"INSERT INTO control_holds(scope,scope_key,hold_type,status,actor) VALUES('global','global','pause-intake','active','fixture')");
  await apply('BETA',{restoreDefaults:true});
  assert.equal((await scheduler.leaseEligible()).length,0);
  // Lift through the existing control state only; an Apps change cannot lift it.
  await query(url,"UPDATE control_holds SET status='lifted' WHERE scope='global'");
  const leased = await scheduler.leaseEligible();
  assert.equal(leased.length,2);
  assert.equal(leased.filter(task => task.projectKey==='ALPHA').length,1);
  assert.equal(leased.filter(task => task.projectKey==='BETA').length,1);

  const sharedBudget = pgSharedBudgetStore(pool);
  const reserve = (jiraKey, stepNumber, estimatedCostMicros) => sharedBudget.reserveStep({
    jiraKey,run:1,stepNumber,step:'intake',globalAccountId:'global:simulation',
    projectAccountId:'project:' + jiraKey.split('-')[0],estimatedCostMicros,
  });
  assert.equal((await reserve('ALPHA-1',1,90_000)).status,'reserved');
  const blocked = await reserve('ALPHA-1',2,20_000);
  assert.equal(blocked.status,'blocked');
  assert.equal(blocked.reason,'apps-cap-exceeded');
  assert.equal((await reserve('BETA-1',1,200_000)).status,'reserved');
  await assert.rejects(() => pgBudgetStore(pool).recordTaskBudgetDecision({
    jiraKey:'ALPHA-1',actor:'fixture-admin',action:'approve-increase',increaseMicros:1,
    // Target the same registered hierarchy as the reservation above. Otherwise
    // the existing hierarchy-mismatch guard rejects before testing the Apps cap.
    budget:{globalAccountId:'global:simulation',projectAccountId:'project:ALPHA'},
  }),/parent budget ceiling/);

  const children = pgSubagentExecutionStore(worker);
  const schedule = buildSubagentExecutionSchedule([{id:'a',files:['a']},{id:'b',files:['b']}], 10_000, false);
  const run = {jiraKey:'ALPHA-2',run:1,workflowId:'lead/ALPHA-2/1',executionId:'00000000-0000-4000-8000-000000000136'};
  const start = input => children.startRun(run,{mode:'subagent-driven',reasons:[],schedule:input});
  const started = await start(schedule);
  assert.deepEqual(groupSubtasks(started.schedule).map(g=>g.length),[1,1]);
  await apply('ALPHA',{policy:{maxChildren:0}});
  // Previously admitted schedule is immutable; a fresh generation cannot
  // bypass the new cap. The duplicate does not create children.
  assert.deepEqual((await start(schedule)).schedule,started.schedule);
  await assert.rejects(() => children.startRun({...run,jiraKey:'ALPHA-3'},{mode:'subagent-driven',reasons:[],schedule}),/child cap/);
  assert.equal((await queryAs(url,'maintenance_writer',"SELECT count(*)::int AS count FROM apps_policy_versions"))[0].count,8);
  await assert.rejects(() => queryAs(url,'event_writer',"INSERT INTO apps_policy_versions(scope_key,policy,actor,operation) VALUES('', '{}','fixture','change')"),/permission denied/);
  await assert.rejects(() => queryAs(url,'control_writer',"UPDATE apps_policy_versions SET actor='different'"),/permission denied/);
});
