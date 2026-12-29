import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ClientBase } from 'pg';

export interface Migration {
  filename: string;
  checksum: string;
  sql: string;
}

export interface MigrationResult {
  baselined: string[];
  applied: string[];
  alreadyApplied: string[];
}

export class MigrationError extends Error {}

/** Ordered migration files: three-digit prefix, then a name, e.g. `001-events.sql`. */
export const migrationFilePattern = /^\d{3}-[A-Za-z0-9._-]+\.sql$/;

/** Statements that would end the runner's per-file transaction early. PL/pgSQL `BEGIN` takes no semicolon. */
const transactionControl = /^\s*(BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|ABORT)(\s+(WORK|TRANSACTION))?\s*;/im;

/** Arbitrary constant shared by every runner so concurrent starts apply migrations once. */
const advisoryLockKey = 5_464_617_206_401_064;

const relation = (name: string) => `to_regclass('public.${name}') IS NOT NULL`;
const index = relation;
const column = (table: string, name: string, dataType?: string) => `EXISTS (
  SELECT 1 FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = '${table}' AND column_name = '${name}'
  ${dataType ? `AND data_type = '${dataType}'` : ''})`;
const constraint = (table: string, name: string) => `EXISTS (
  SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.${table}') AND conname = '${name}')`;
const maintenanceWriterGrant = (table: string) => `EXISTS (
  SELECT 1 FROM information_schema.role_table_grants
  WHERE table_schema = 'public' AND table_name = '${table}' AND grantee = 'maintenance_writer' AND privilege_type = 'INSERT')`;
const all = (...conditions: string[]) => conditions.join(' AND ');

/**
 * Detection queries for files applied through `/docker-entrypoint-initdb.d/` before
 * `schema_migrations` existed. A volume only received the files that were mounted when it
 * was created, so each file is recorded as applied only when every object it is known by
 * is present. Files whose objects are absent run as ordinary pending migrations. Files
 * added after automated migrations need no entry here.
 *
 * 014 is deliberately absent: it is safe to re-run, and earlier volumes may hold an older
 * version of it whose data fixes were applied by hand, so it runs once on every legacy volume.
 *
 * 031, 036 and 037 grant access to the maintenance roles only if 010 has already created them.
 * They are safe to re-run, so a volume without those grants runs them again after 010.
 */
export const legacyMigrationMarkers: Readonly<Record<string, string>> = {
  '001-events.sql': relation('lead_events'),
  '002-jira-runs.sql': relation('jira_runs'),
  '003-triage-decisions.sql': all(relation('run_pinned_versions'), relation('triage_decisions')),
  '004-human-decisions.sql': relation('human_decisions'),
  '005-lead-event-duration.sql': column('lead_events', 'duration_ms', 'bigint'),
  '006-budgets.sql': all(
    relation('budget_accounts'), relation('task_budget_decisions'),
    relation('step_budget_reservations'), relation('budget_events'),
  ),
  '007-clarity-task-plans.sql': relation('task_plans'),
  '008-run-cancellation.sql': all(
    relation('run_cancellations'), relation('run_artifacts'), relation('lead_dispatches'), relation('control_actions'),
  ),
  '009-native-implementation.sql': relation('implementation_runs'),
  '010-maintenance-backup-retention.sql': all(
    relation('maintenance_backup_runs'), relation('maintenance_audit_archive'), relation('lead_events_with_archive'),
  ),
  '011-subscription-accounts.sql': all(
    relation('subscription_accounts'), relation('run_subscription_account_references'),
    index('subscription_accounts_provider_config_home_active'),
  ),
  '012-verification-loop.sql': relation('verification_runs'),
  '013-project-lifecycle.sql': relation('project_lifecycle'),
  '015-independent-review.sql': relation('independent_review_runs'),
  '016-task-scheduling.sql': all(relation('task_scheduler_tasks'), relation('task_scheduler_events')),
  '017-pr-approval.sql': all(relation('pr_approval_runs'), column('human_decisions', 'decision_round')),
  '018-acceptance-tests.sql': relation('acceptance_test_runs'),
  '020-subagent-execution.sql': all(relation('subagent_execution_runs'), relation('subagent_child_runs')),
  '021-merge-queue.sql': relation('merge_queue_runs'),
  '022-agent-task-proposals.sql': relation('agent_task_proposals'),
  '023-serialized-merge.sql': all(
    relation('serialized_merge_lanes'), relation('serialized_merge_runs'), index('serialized_merge_lane_waiting_order'),
  ),
  '024-post-merge.sql': all(relation('post_merge_runs'), relation('human_decision_requests')),
  '025-run-recovery-jira-edits.sql': all(
    relation('run_recovery_checkpoints'), relation('run_recovery_commands'),
    relation('run_recovery_events'), relation('jira_task_reopens'),
    column('step_budget_reservations', 'attempt'), column('subagent_execution_runs', 'generation'),
    constraint('subagent_child_runs', 'subagent_child_runs_jira_key_run_generation_fkey'),
  ),
  '026-shared-budgets.sql': all(
    column('budget_accounts', 'initial_ceiling_micros'),
    relation('budget_monthly_resets'), relation('budget_period_usage_snapshots'),
    index('step_budget_reservations_task_period'),
  ),
  '027-provider-capacity.sql': all(
    relation('provider_capacity_policies'), relation('provider_capacity_steps'),
    relation('provider_capacity_notifications'), relation('provider_pace_resets'),
  ),
  '029-retro-memory-proposals.sql': all(relation('retro_runs'), relation('memory_proposal_events')),
  '030-provider-routing.sql': all(
    relation('provider_routing_models'), relation('provider_routing_health'),
    relation('provider_routing_sessions'), relation('provider_routing_interventions'),
  ),
  '031-memory-consolidation.sql': all(
    relation('memory_consolidation_runs'), relation('memory_entries'), relation('run_memory_context_pins'),
    maintenanceWriterGrant('memory_consolidation_runs'),
  ),
  '032-deployments.sql': all(relation('deployment_runs'), index('deployment_runs_interventions_idx')),
  '033-incident-triage.sql': all(relation('incident_triage_runs'), index('incident_triage_runs_project_fingerprint_idx')),
  '034-stuck-work.sql': all(relation('stuck_work_incidents'), index('stuck_work_incidents_status_idx')),
  '035-task-pr-reports.sql': all(relation('skill_invocation_events'), index('skill_invocation_events_project_skill_idx')),
  '036-role-scorecards.sql': all(
    relation('stage1_decision_comparisons'), relation('role_scorecards'), relation('routing_update_proposals'),
    maintenanceWriterGrant('role_scorecards'),
  ),
  '037-jira-reconciliation.sql': all(
    relation('jira_reconciliation_runs'), relation('jira_reconciliation_actions'), relation('run_workflow_versions'),
    maintenanceWriterGrant('jira_reconciliation_runs'),
  ),
  '038-jira-run-recovery-edits.sql': all(
    `EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'run_recovery_events_event_type_check' AND pg_get_constraintdef(oid) LIKE '%scope-recheck-replan%')`,
    `to_regclass('public.jira_runs') IS NOT NULL AND has_table_privilege('control_writer', 'public.jira_runs', 'SELECT')`,
  ),
};

export function migrationChecksum(contents: Buffer | string): string {
  return createHash('sha256').update(contents).digest('hex');
}

export async function loadMigrations(directory: string): Promise<Migration[]> {
  const sqlFiles = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort();
  const misnamed = sqlFiles.filter((name) => !migrationFilePattern.test(name));
  if (misnamed.length) {
    throw new MigrationError(`Rename ${misnamed.join(', ')} to the NNN-name.sql pattern so it is applied in order.`);
  }
  const seen = new Set<string>();
  const migrations: Migration[] = [];
  for (const filename of sqlFiles) {
    const prefix = filename.slice(0, 3);
    if (seen.has(prefix)) throw new MigrationError(`Two migrations share the number ${prefix} in ${directory}.`);
    seen.add(prefix);
    const contents = await readFile(join(directory, filename));
    const sql = contents.toString('utf8');
    const control = transactionControl.exec(sql);
    if (control) {
      throw new MigrationError(`${filename} contains "${control[0].trim()}". Remove it: each migration already runs in its own transaction.`);
    }
    migrations.push({ filename, checksum: migrationChecksum(contents), sql });
  }
  return migrations;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function rollback(client: ClientBase): Promise<void> {
  try {
    await client.query('ROLLBACK');
  } catch {
    // The original error is the one worth reporting.
  }
}

async function startTracking(
  client: ClientBase, migrations: Migration[], log: (message: string) => void,
): Promise<string[]> {
  const baselined: string[] = [];
  await client.query('BEGIN');
  try {
    await client.query(`CREATE TABLE schema_migrations (
      filename text PRIMARY KEY,
      checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
      applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`);
    // A fresh database matches no marker, so this only records anything on a legacy volume.
    for (const migration of migrations) {
      const marker = legacyMigrationMarkers[migration.filename];
      if (!marker) continue;
      const { rows: [{ present }] } = await client.query<{ present: boolean }>(`SELECT (${marker}) AS present`);
      if (!present) continue;
      await client.query(
        'INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)',
        [migration.filename, migration.checksum],
      );
      baselined.push(migration.filename);
    }
    await client.query('COMMIT');
    if (baselined.length) log('Existing schema found; recorded the migrations PostgreSQL initialization had applied.');
  } catch (error) {
    await rollback(client);
    throw new MigrationError(`Could not start migration tracking: ${errorMessage(error)}`);
  }
  return baselined;
}

/**
 * Applies pending migrations in filename order, one transaction per file, recording each
 * in `schema_migrations`. Stops at the first failure. Refuses to run anything when an
 * applied file is missing or its contents changed. Connect as the database owner.
 */
export async function runMigrations(
  client: ClientBase, migrations: Migration[], log: (message: string) => void = () => undefined,
): Promise<MigrationResult> {
  await client.query('SELECT pg_advisory_lock($1)', [advisoryLockKey]);
  try {
    const { rows: [{ tracked }] } = await client.query<{ tracked: boolean }>(
      `SELECT ${relation('schema_migrations')} AS tracked`,
    );
    const baselined = tracked ? [] : await startTracking(client, migrations, log);

    const { rows } = await client.query<{ filename: string; checksum: string }>(
      'SELECT filename, checksum FROM schema_migrations ORDER BY filename',
    );
    const files = new Map(migrations.map((migration) => [migration.filename, migration]));
    for (const row of rows) {
      const migration = files.get(row.filename);
      if (!migration) {
        throw new MigrationError(`Applied migration ${row.filename} is missing from the migrations directory.`);
      }
      if (migration.checksum !== row.checksum) {
        throw new MigrationError(
          `Applied migration ${row.filename} was modified (recorded checksum ${row.checksum}, file checksum ${migration.checksum}). `
          + 'Add a new migration file instead of editing an applied one.',
        );
      }
    }

    const done = new Set(rows.map((row) => row.filename));
    const latestApplied = rows.at(-1)?.filename;
    const applied: string[] = [];
    for (const migration of migrations) {
      if (done.has(migration.filename)) continue;
      if (latestApplied && migration.filename < latestApplied) {
        log(`Warning: ${migration.filename} is applied after the later ${latestApplied}.`);
      }
      log(`Applying ${migration.filename}`);
      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query(
          'INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)',
          [migration.filename, migration.checksum],
        );
        await client.query('COMMIT');
      } catch (error) {
        await rollback(client);
        throw new MigrationError(`Migration ${migration.filename} failed: ${errorMessage(error)}`);
      }
      applied.push(migration.filename);
    }
    return {
      baselined,
      applied,
      alreadyApplied: rows.map((row) => row.filename).filter((name) => !baselined.includes(name)),
    };
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [advisoryLockKey]).catch(() => undefined);
  }
}
