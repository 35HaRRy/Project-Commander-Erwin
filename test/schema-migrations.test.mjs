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

  // Prove source-level dedupe across independent writer pools and runs, using
  // only synthetic tracker and durable outbox records. No network sends.
  const { submitConfirmedBuildPrerequisite } = await import('../dist/build-prerequisite-proposals.js');
  // Migration 041 intentionally clears legacy role passwords. Use the fixture
  // administrator connection only to assume the restricted role, not to modify
  // passwords or run the proposal operations as the database owner.
  const workers = [new pg.Pool({ connectionString: url }), new pg.Pool({ connectionString: url })];
  const writerPools = workers.map(pool => ({
    async connect() {
      const client = await pool.connect();
      try {
        await client.query('SET ROLE event_writer');
        assert.equal((await client.query('SELECT current_user AS role')).rows[0].role, 'event_writer');
        return client;
      } catch (error) { client.release(true); throw error; }
    },
  }));
  const source = { jiraKey: 'PREREQ-100', run: 1, workflowId: 'lead/PREREQ-100/1', executionId: crypto.randomUUID() };
  let creates = 0;
  const tasks = [];
  const jira = {
    async searchSimilar() { return tasks; },
    async createProposal(input) {
      creates++;
      await delay(25);
      tasks.push({ key: 'PREREQ-200', title: input.title, labels: input.labels, status: 'Awaiting Human' });
      return { key: 'PREREQ-200' };
    },
    async ensureProposalState() { return { status: 'Awaiting Human', labels: ['disengaged'] }; },
  };
  try {
    const results = await Promise.all([
      submitConfirmedBuildPrerequisite(writerPools[0], source, 'b'.repeat(64), 'U123', jira, 'PREREQ'),
      submitConfirmedBuildPrerequisite(writerPools[1], { ...source, run: 2, executionId: crypto.randomUUID() }, 'b'.repeat(64), 'U123', jira, 'PREREQ'),
    ]);
    assert.equal(creates, 1);
    assert.ok(results.every(result => result.results[0].createdTaskKey === 'PREREQ-200'));
    assert.deepEqual(await query(url, "SELECT count(*)::int AS count FROM build_prerequisite_notifications WHERE source_jira_key='PREREQ-100'"), [{ count: 1 }]);
    assert.deepEqual(await query(url, "SELECT count(*)::int AS count FROM agent_task_proposals WHERE jira_key='PREREQ-100' AND created_task_key='PREREQ-200' AND slack_notified_at IS NULL"), [{ count: 2 }]);
    await assert.rejects(() => queryAs(url, 'event_writer', "DELETE FROM build_prerequisite_notifications WHERE source_jira_key='PREREQ-100'"), /permission denied/);
    const { DefinitiveAgentTaskJiraRejection } = await import('../dist/agent-task-proposals.js');
    const rejectedSource = { ...source, jiraKey: 'PREREQ-101', executionId: crypto.randomUUID() };
    const rejectedJira = { ...jira, async searchSimilar() { return []; }, async createProposal() {
      throw new DefinitiveAgentTaskJiraRejection(429);
    } };
    await assert.rejects(() => submitConfirmedBuildPrerequisite(writerPools[0], rejectedSource,
      'c'.repeat(64), 'U123', rejectedJira, 'PREREQ'), /429/);
    assert.deepEqual(await query(url, "SELECT status FROM agent_task_proposals WHERE jira_key='PREREQ-101'"), [{ status: 'create-rejected' }]);
    assert.deepEqual(await query(url, "SELECT count(*)::int AS count FROM build_prerequisite_notifications WHERE source_jira_key='PREREQ-101'"), [{ count: 0 }]);
    const recovered = await submitConfirmedBuildPrerequisite(writerPools[1], { ...rejectedSource, run: 2 },
      'c'.repeat(64), 'U123', { ...jira, async searchSimilar() { return []; }, async createProposal() { return { key: 'PREREQ-201' }; } }, 'PREREQ');
    assert.equal(recovered.results[0].createdTaskKey, 'PREREQ-201');
    assert.deepEqual(await query(url, "SELECT count(*)::int AS count FROM build_prerequisite_notifications WHERE source_jira_key='PREREQ-101'"), [{ count: 1 }]);

  } finally { await Promise.all(workers.map(pool => pool.end())); }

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
