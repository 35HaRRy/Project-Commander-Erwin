import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { activityInfo } from '@temporalio/activity';
import type { Client } from '@temporalio/client';
import type { Pool, PoolClient } from 'pg';
import { resolveExportLimits } from './db-pool';

export const maintenancePolicyVersion = '2026-12-15';
export const maintenanceTaskQueue = 'maintenance';

export const maintenanceRetention = {
  eventHistoryDays: 365,
  dailyBackupDays: 35,
  monthlyBackupDays: 397,
  restoreEvidenceDays: 397,
} as const;

export function maintenanceDatabaseConfig(
  env: NodeJS.ProcessEnv,
  prefix: 'MAINTENANCE_READER' | 'MAINTENANCE_WRITER',
  role: 'maintenance_reader' | 'maintenance_writer',
) {
  const password = env[`${prefix}_PASSWORD`];
  if (password) {
    return {
      host: env.MAINTENANCE_DATABASE_HOST ?? 'postgres',
      port: Number(env.MAINTENANCE_DATABASE_PORT ?? '5432'),
      database: env.MAINTENANCE_DATABASE_NAME ?? 'erwin',
      user: role,
      password,
    };
  }
  const connectionString = env[`${prefix}_DATABASE_URL`];
  if (!connectionString) throw new Error(`${prefix}_PASSWORD or ${prefix}_DATABASE_URL is required for maintenance.`);
  return { connectionString };
}

export function maintenanceRolePassword(
  env: NodeJS.ProcessEnv,
  prefix: 'MAINTENANCE_READER' | 'MAINTENANCE_WRITER',
  expectedRole: 'maintenance_reader' | 'maintenance_writer',
): string {
  const direct = env[`${prefix}_PASSWORD`];
  if (direct) return direct;
  const connectionString = env[`${prefix}_DATABASE_URL`];
  if (!connectionString) throw new Error(`${expectedRole} connection configuration is required for maintenance.`);
  const url = new URL(connectionString);
  const role = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  if (role !== expectedRole) throw new Error(`${prefix}_DATABASE_URL must authenticate as ${expectedRole}.`);
  if (!password) throw new Error(`${prefix}_DATABASE_URL must include a password.`);
  return password;
}

export interface MemoryRepositorySource {
  name: string;
  path: string;
}

export interface MaintenanceActivityConfig {
  writerPool: Pool;
  readerPool: Pool;
  backupRoot: string;
  memoryRepositories: MemoryRepositorySource[];
  temporal: Client;
}

export interface MaintenanceJobInput {
  trigger?: string;
  workflowId?: string;
  backupId?: string;
  eventHistoryOlderThanDays?: number;
}

interface TableBackupMetadata {
  rowCount: number;
  sha256: string;
  file: string;
}

interface BackupManifest {
  policyVersion: string;
  backupId: string;
  trigger: string;
  startedAt: string;
  completedAt: string;
  retention: typeof maintenanceRetention;
  postgres: {
    tables: Record<string, TableBackupMetadata>;
  };
  temporal: {
    namespace: string;
    executionCount: number;
    sha256: string;
    executions: { workflowId: string; runId: string; type: string; historyEventCount: number; sha256: string }[];
  };
  memory: {
    repositories: { name: string; sourcePath: string; fileCount: number; sha256: string; files: { path: string; sha256: string; bytes: number }[] }[];
  };
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function canonicalize(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return Array.from(value);
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const item = canonicalize((value as Record<string, unknown>)[key]);
      if (item !== undefined) output[key] = item;
    }
    return output;
  }
  return value;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function jsonable(value: unknown): unknown {
  return canonicalize(value);
}

function requireSafeId(value: string, name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value)) throw new Error(`${name} is not a safe artifact identifier.`);
  return value;
}

function quoteIdentifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(value)) throw new Error(`Unsafe PostgreSQL identifier ${value}.`);
  return `"${value}"`;
}

function requireSafeRelativePath(value: string, name: string): string {
  const segments = value.split('/');
  if (value.startsWith('/') || segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`${name} is not a safe relative artifact path.`);
  }
  return value;
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(temporary, file);
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, 'utf8')) as T;
}

function digestRows(rows: unknown[]): string {
  return sha256(JSON.stringify(rows.map((row) => sha256(stableStringify(row))).sort()));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function insertRunning(
  pool: Pool,
  table: 'maintenance_backup_runs' | 'maintenance_restore_rehearsals' | 'maintenance_cleanup_runs',
  idColumn: 'backup_id' | 'rehearsal_id' | 'cleanup_id',
  id: string,
  workflowId: string | undefined,
  trigger: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO ${table} (${idColumn}, workflow_id, trigger, status)
     VALUES ($1, $2, $3, 'running')
     ON CONFLICT DO NOTHING`,
    [id, workflowId ?? `manual/${id}`, trigger],
  );
}

async function completeJob(
  pool: Pool,
  table: 'maintenance_backup_runs' | 'maintenance_restore_rehearsals' | 'maintenance_cleanup_runs',
  idColumn: 'backup_id' | 'rehearsal_id' | 'cleanup_id',
  id: string,
  status: 'succeeded' | 'verified' | 'failed',
  details: unknown,
  error?: string,
  destination?: string,
  backupId?: string,
): Promise<void> {
  const parameters: unknown[] = [id, status, JSON.stringify(details), error ?? null];
  let assignments = '';
  if (table === 'maintenance_backup_runs') {
    parameters.push(destination ?? null);
    assignments += `, destination = $${parameters.length}`;
  }
  if (table === 'maintenance_restore_rehearsals') {
    parameters.push(backupId ?? null);
    assignments += `, backup_id = COALESCE(backup_id, $${parameters.length})`;
  }
  await pool.query(
    `UPDATE ${table}
     SET status = $2, completed_at = clock_timestamp(), details = $3::jsonb, error = $4${assignments}
     WHERE ${idColumn} = $1`,
    parameters,
  );
}

async function exportTable(client: PoolClient, table: string, directory: string): Promise<TableBackupMetadata> {
  const quotedTable = quoteIdentifier(table);
  const file = path.join(directory, `${table}.jsonl`);
  await mkdir(directory, { recursive: true });
  const output = await open(file, 'w');
  const rowHashes: string[] = [];
  let rowCount = 0;
  try {
    await client.query(`DECLARE maintenance_export_cursor NO SCROLL CURSOR FOR SELECT row_to_json(t) AS row FROM ${quotedTable} AS t`);
    for (;;) {
      const batch = await client.query<{ row: unknown }>('FETCH 500 FROM maintenance_export_cursor');
      if (batch.rows.length === 0) break;
      for (const { row } of batch.rows) {
        const canonical = canonicalize(row);
        rowHashes.push(sha256(stableStringify(canonical)));
        await output.write(`${JSON.stringify(canonical)}\n`, null, 'utf8');
        rowCount++;
      }
    }
    await client.query('CLOSE maintenance_export_cursor');
  } finally {
    await output.close();
  }
  return {
    rowCount,
    sha256: sha256(JSON.stringify(rowHashes.sort())),
    file: `postgres/${table}.jsonl`,
  };
}

async function exportPostgres(pool: Pool, directory: string): Promise<Record<string, TableBackupMetadata>> {
  const limits = resolveExportLimits();
  const client = await pool.connect();
  let clientError: Error | null = null;
  const onClientError = (error: Error) => {
    clientError ??= error;
  };
  client.on('error', onClientError);
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      await client.query(`SET LOCAL statement_timeout = ${limits.statementTimeoutMs}`);
      await client.query(`SET LOCAL idle_in_transaction_session_timeout = ${limits.idleInTransactionSessionTimeoutMs}`);
      const tables = await client.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
         ORDER BY table_name`,
      );
      const metadata: Record<string, TableBackupMetadata> = {};
      for (const { table_name: table } of tables.rows) {
        if (clientError) throw clientError;
        metadata[table] = await exportTable(client, table, directory);
      }
      if (clientError) throw clientError;
      await client.query('COMMIT');
      return metadata;
    } catch (error) {
      if (!clientError) {
        try { await client.query('ROLLBACK'); } catch { /* preserve the export failure */ }
      }
      throw error;
    }
  } finally {
    client.off('error', onClientError);
    client.release(clientError ?? undefined);
  }
}

async function exportTemporal(client: Client, directory: string): Promise<BackupManifest['temporal']> {
  await mkdir(directory, { recursive: true });
  const namespace = client.options.namespace;
  const executions: { summary: unknown; history: unknown }[] = [];
  const summaries: BackupManifest['temporal']['executions'] = [];
  for await (const info of client.workflow.list({ pageSize: 100 })) {
    const history = await client.workflow.getHandle(info.workflowId, info.runId).fetchHistory();
    const execution = {
      summary: jsonable({
        type: info.type,
        workflowId: info.workflowId,
        runId: info.runId,
        taskQueue: info.taskQueue,
        status: info.status,
        historyLength: info.historyLength,
        startTime: info.startTime,
        closeTime: info.closeTime,
      }),
      history: jsonable(history),
    };
    executions.push(execution);
    summaries.push({
      workflowId: info.workflowId,
      runId: info.runId,
      type: info.type,
      historyEventCount: history.events?.length ?? 0,
      sha256: sha256(stableStringify(execution)),
    });
  }
  await writeJson(path.join(directory, 'executions.json'), { namespace, executions });
  return {
    namespace,
    executionCount: executions.length,
    sha256: digestRows(executions),
    executions: summaries,
  };
}

async function walkFiles(root: string): Promise<string[]> {
  const output: string[] = [];
  async function walk(relative: string): Promise<void> {
    const directory = path.join(root, relative);
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const childRelative = relative ? path.join(relative, entry.name) : entry.name;
      if (entry.isDirectory()) {
        await walk(childRelative);
      } else if (entry.isFile()) {
        output.push(childRelative);
      }
    }
  }
  await walk('');
  return output;
}

async function copyMemoryRepositories(
  repositories: MemoryRepositorySource[],
  destination: string,
): Promise<BackupManifest['memory']['repositories']> {
  const backedUp: BackupManifest['memory']['repositories'] = [];
  for (const repository of repositories) {
    requireSafeId(repository.name, 'Memory repository name');
    const files: { path: string; sha256: string; bytes: number }[] = [];
    if (!(await exists(repository.path))) {
      throw new Error(`Configured memory repository ${repository.name} is missing at ${repository.path}.`);
    }
    for (const relative of await walkFiles(repository.path)) {
      const source = path.join(repository.path, relative);
      const target = path.join(destination, repository.name, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(source, target);
      const content = await readFile(target);
      files.push({
        path: relative.split(path.sep).join('/'),
        sha256: sha256(content),
        bytes: content.byteLength,
      });
    }
    backedUp.push({
      name: repository.name,
      sourcePath: repository.path,
      fileCount: files.length,
      sha256: sha256(JSON.stringify(files.map((file) => [file.path, file.sha256]).sort())),
      files,
    });
  }
  return backedUp;
}

function jobId(prefix: string, workflowId: string | undefined): string {
  return `${prefix}-${sha256(workflowId ?? randomUUID()).slice(0, 32)}`;
}

async function runBackup(config: MaintenanceActivityConfig, input: MaintenanceJobInput) {
  const backupId = `${jobId('backup', input.workflowId)}-attempt-${activityInfo().attempt}`;
  const trigger = input.trigger ?? 'manual';
  await mkdir(config.backupRoot, { recursive: true });
  await insertRunning(config.writerPool, 'maintenance_backup_runs', 'backup_id', backupId, input.workflowId, trigger);
  const destination = path.join(config.backupRoot, backupId);
  try {
    requireSafeId(backupId, 'Backup id');
    await rm(destination, { recursive: true, force: true });
    await mkdir(destination, { recursive: true });
    const startedAt = new Date().toISOString();
    const postgres = await exportPostgres(config.readerPool, path.join(destination, 'postgres'));
    const temporal = await exportTemporal(config.temporal, path.join(destination, 'temporal'));
    const repositories = await copyMemoryRepositories(config.memoryRepositories, path.join(destination, 'memory'));
    const completedAt = new Date().toISOString();
    const manifest: BackupManifest = {
      policyVersion: maintenancePolicyVersion,
      backupId,
      trigger,
      startedAt,
      completedAt,
      retention: maintenanceRetention,
      postgres: { tables: postgres },
      temporal,
      memory: { repositories },
    };
    await writeJson(path.join(destination, 'manifest.json'), manifest);
    const details = {
      policyVersion: maintenancePolicyVersion,
      backupId,
      destination,
      postgres: { tables: postgres },
      temporal,
      memory: {
        repositories: repositories.map((repository) => ({
          name: repository.name,
          sourcePath: repository.sourcePath,
          fileCount: repository.fileCount,
          sha256: repository.sha256,
        })),
      },
    };
    await completeJob(
      config.writerPool, 'maintenance_backup_runs', 'backup_id', backupId,
      'succeeded', details, undefined, destination,
    );
    return details;
  } catch (error) {
    await rm(destination, { recursive: true, force: true }).catch(() => undefined);
    await completeJob(
      config.writerPool, 'maintenance_backup_runs', 'backup_id', backupId,
      'failed', { backupId, destination }, errorMessage(error), destination,
    );
    throw error;
  }
}

async function latestSuccessfulBackup(pool: Pool): Promise<string | undefined> {
  const { rows } = await pool.query<{ backup_id: string }>(
    `SELECT backup_id FROM maintenance_backup_runs
     WHERE status = 'succeeded'
     ORDER BY completed_at DESC NULLS LAST, started_at DESC
     LIMIT 1`,
  );
  return rows[0]?.backup_id;
}

async function readJsonl(file: string): Promise<unknown[]> {
  const content = await readFile(file, 'utf8');
  return content.split('\n').filter(Boolean).map((line) => JSON.parse(line) as unknown);
}

function rehearsalSchema(rehearsalId: string): string {
  return `restore_${rehearsalId.replace(/[^A-Za-z0-9_]/g, '_').replace(/^[^A-Za-z_]+/, 'r_').slice(0, 48)}`;
}

async function verifyRowsInSchema(client: PoolClient, schema: string, dataset: string, name: string, rows: unknown[]): Promise<{ rowCount: number; sha256: string }> {
  await client.query(`DELETE FROM ${quoteIdentifier(schema)}.restored_rows WHERE dataset = $1 AND object_name = $2`, [dataset, name]);
  for (const [index, row] of rows.entries()) {
    await client.query(
      `INSERT INTO ${quoteIdentifier(schema)}.restored_rows (dataset, object_name, row_index, row_data) VALUES ($1, $2, $3, $4::jsonb)`,
      [dataset, name, index, stableStringify(row)],
    );
  }
  const { rows: restored } = await client.query<{ row_data: unknown }>(
    `SELECT row_data FROM ${quoteIdentifier(schema)}.restored_rows WHERE dataset = $1 AND object_name = $2 ORDER BY row_index`,
    [dataset, name],
  );
  const restoredRows = restored.map(({ row_data: row }) => typeof row === 'string' ? JSON.parse(row) : row);
  return { rowCount: restoredRows.length, sha256: digestRows(restoredRows) };
}

async function verifyMemoryRestore(
  backupDirectory: string,
  restoreDirectory: string,
  manifest: BackupManifest,
): Promise<number> {
  let checked = 0;
  for (const repository of manifest.memory.repositories) {
    requireSafeId(repository.name, 'Memory repository name');
    for (const file of repository.files) {
      const relative = requireSafeRelativePath(file.path, 'Memory repository file');
      const source = path.join(backupDirectory, 'memory', repository.name, ...relative.split('/'));
      const target = path.join(restoreDirectory, 'memory', repository.name, ...relative.split('/'));
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(source, target);
      const content = await readFile(target);
      if (sha256(content) !== file.sha256) {
        throw new Error(`Memory restore hash mismatch for ${repository.name}/${file.path}.`);
      }
      checked++;
    }
  }
  return checked;
}

async function rehearseRestore(config: MaintenanceActivityConfig, input: MaintenanceJobInput) {
  const rehearsalId = jobId('rehearsal', input.workflowId);
  const trigger = input.trigger ?? 'manual';
  await mkdir(config.backupRoot, { recursive: true });
  await insertRunning(config.writerPool, 'maintenance_restore_rehearsals', 'rehearsal_id', rehearsalId, input.workflowId, trigger);
  let backupId = input.backupId;
  try {
    backupId ??= await latestSuccessfulBackup(config.writerPool);
    if (!backupId) throw new Error('No successful backup is available for restore rehearsal.');
    requireSafeId(backupId, 'Backup id');
    const backupDirectory = path.join(config.backupRoot, backupId);
    const manifest = await readJson<BackupManifest>(path.join(backupDirectory, 'manifest.json')).catch(() => {
      throw new Error(`Backup ${backupId} not found or has no readable manifest.`);
    });
    if (manifest.backupId !== backupId || manifest.policyVersion !== maintenancePolicyVersion) {
      throw new Error(`Backup ${backupId} manifest does not match policy ${maintenancePolicyVersion}.`);
    }

    const schema = rehearsalSchema(rehearsalId);
    const restoreDirectory = path.join(config.backupRoot, 'restore-rehearsals', rehearsalId);
    await mkdir(restoreDirectory, { recursive: true });
    const client = await config.writerPool.connect();
    let tablesChecked = 0;
    try {
      await client.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`);
      await client.query(`CREATE SCHEMA ${quoteIdentifier(schema)}`);
      await client.query(
        `CREATE TABLE ${quoteIdentifier(schema)}.restored_rows (
          dataset text NOT NULL,
          object_name text NOT NULL,
          row_index integer NOT NULL,
          row_data jsonb NOT NULL,
          PRIMARY KEY (dataset, object_name, row_index)
        )`,
      );
      for (const [table, metadata] of Object.entries(manifest.postgres.tables)) {
        quoteIdentifier(table);
        if (metadata.file !== `postgres/${table}.jsonl`) {
          throw new Error(`Backup artifact path for PostgreSQL table ${table} is invalid.`);
        }
        const rows = await readJsonl(path.join(backupDirectory, requireSafeRelativePath(metadata.file, 'PostgreSQL backup artifact')));
        const sourceDigest = digestRows(rows);
        if (rows.length !== metadata.rowCount || sourceDigest !== metadata.sha256) {
          throw new Error(`Backup artifact for PostgreSQL table ${table} failed verification before restore.`);
        }
        const restored = await verifyRowsInSchema(client, schema, 'postgres', table, rows);
        if (restored.rowCount !== metadata.rowCount || restored.sha256 !== metadata.sha256) {
          throw new Error(`Restored PostgreSQL table ${table} failed representative hash verification.`);
        }
        tablesChecked++;
      }

      const temporalArtifact = await readJson<{ namespace: string; executions: unknown[] }>(
        path.join(backupDirectory, 'temporal', 'executions.json'),
      );
      if (digestRows(temporalArtifact.executions) !== manifest.temporal.sha256) {
        throw new Error('Temporal backup artifact failed verification before restore.');
      }
      const restoredTemporal = await verifyRowsInSchema(client, schema, 'temporal', 'executions', temporalArtifact.executions);
      if (restoredTemporal.sha256 !== manifest.temporal.sha256) {
        throw new Error('Restored Temporal data failed representative hash verification.');
      }

      const filesChecked = await verifyMemoryRestore(backupDirectory, restoreDirectory, manifest);
      const details = {
        rehearsalId,
        backupId,
        schema,
        isolated: true,
        representativeRecords: {
          postgres: { tablesChecked },
          temporal: { executionsChecked: temporalArtifact.executions.length },
          memory: { filesChecked },
        },
      };
      await completeJob(
        config.writerPool, 'maintenance_restore_rehearsals', 'rehearsal_id', rehearsalId,
        'verified', details, undefined, undefined, backupId,
      );
      return details;
    } finally {
      try {
        await client.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`);
      } finally {
        client.release();
      }
    }
  } catch (error) {
    await completeJob(
      config.writerPool, 'maintenance_restore_rehearsals', 'rehearsal_id', rehearsalId,
      'failed', { rehearsalId, backupId, isolated: true }, errorMessage(error), undefined, backupId,
    );
    return { rehearsalId, backupId, status: 'failed', error: errorMessage(error) };
  }
}

async function cleanupExpiredEventHistory(pool: Pool, olderThanDays: number) {
  const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const expired = await client.query<{ execution_id: string }>(
      `SELECT execution_id::text
       FROM lead_events
       GROUP BY execution_id
       HAVING bool_or(step = 'close' AND outcome <> 'started')
          AND max(occurred_at) < $1`,
      [cutoff],
    );
    const executionIds = expired.rows.map(({ execution_id: id }) => id);
    if (executionIds.length === 0) {
      await client.query('COMMIT');
      return { expiredExecutions: 0, archivedRows: 0, deletedRows: 0, liveExecutionsRetained: 0, cutoff: cutoff.toISOString() };
    }
    const archived = await client.query<{ archived_count: number }>(
      'SELECT public.archive_expired_lead_events($1::uuid[]) AS archived_count',
      [executionIds],
    );
    const deleted = await client.query(
      'DELETE FROM lead_events WHERE execution_id = ANY($1::uuid[])',
      [executionIds],
    );
    const live = await client.query<{ count: string }>(
      `SELECT count(DISTINCT execution_id) FROM lead_events
       WHERE NOT (execution_id = ANY($1::uuid[]))`,
      [executionIds],
    );
    await client.query('COMMIT');
    return {
      expiredExecutions: executionIds.length,
      archivedRows: archived.rows[0]?.archived_count ?? 0,
      deletedRows: deleted.rowCount ?? 0,
      liveExecutionsRetained: Number(live.rows[0]?.count ?? 0),
      cutoff: cutoff.toISOString(),
    };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* preserve the cleanup failure */ }
    throw error;
  } finally {
    client.release();
  }
}

async function removeExpiredBackupArtifacts(root: string): Promise<{ backupDirectoriesRemoved: number; rehearsalDirectoriesRemoved: number }> {
  const now = Date.now();
  const incompleteArtifactRetentionMs = 24 * 60 * 60 * 1000;
  let backupDirectoriesRemoved = 0;
  let rehearsalDirectoriesRemoved = 0;
  if (!(await exists(root))) return { backupDirectoriesRemoved, rehearsalDirectoriesRemoved };
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^backup-[a-f0-9]{32}-attempt-\d+$/.test(entry.name)) continue;
    const directory = path.join(root, entry.name);
    const manifestFile = path.join(directory, 'manifest.json');
    if (!(await exists(manifestFile))) {
      const info = await stat(directory);
      if (now - info.mtimeMs > incompleteArtifactRetentionMs) {
        await rm(directory, { recursive: true, force: true });
        backupDirectoriesRemoved++;
      }
      continue;
    }
    let manifest: BackupManifest;
    try {
      manifest = await readJson<BackupManifest>(manifestFile);
    } catch {
      continue;
    }
    const completedAt = Date.parse(manifest.completedAt);
    if (!Number.isFinite(completedAt)) continue;
    const monthly = new Date(completedAt).getUTCDate() === 1;
    const retentionDays = monthly ? maintenanceRetention.monthlyBackupDays : maintenanceRetention.dailyBackupDays;
    if (now - completedAt > retentionDays * 24 * 60 * 60 * 1000) {
      await rm(directory, { recursive: true, force: true });
      backupDirectoriesRemoved++;
    }
  }
  const rehearsalRoot = path.join(root, 'restore-rehearsals');
  if (await exists(rehearsalRoot)) {
    for (const entry of await readdir(rehearsalRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const directory = path.join(rehearsalRoot, entry.name);
      const info = await stat(directory);
      if (now - info.mtimeMs > maintenanceRetention.restoreEvidenceDays * 24 * 60 * 60 * 1000) {
        await rm(directory, { recursive: true, force: true });
        rehearsalDirectoriesRemoved++;
      }
    }
  }
  return { backupDirectoriesRemoved, rehearsalDirectoriesRemoved };
}

async function runCleanup(config: MaintenanceActivityConfig, input: MaintenanceJobInput) {
  const cleanupId = jobId('cleanup', input.workflowId);
  const trigger = input.trigger ?? 'manual';
  await mkdir(config.backupRoot, { recursive: true });
  await insertRunning(config.writerPool, 'maintenance_cleanup_runs', 'cleanup_id', cleanupId, input.workflowId, trigger);
  try {
    const eventHistory = await cleanupExpiredEventHistory(
      config.writerPool,
      Math.max(input.eventHistoryOlderThanDays ?? maintenanceRetention.eventHistoryDays, maintenanceRetention.eventHistoryDays),
    );
    const artifacts = await removeExpiredBackupArtifacts(config.backupRoot);
    const details = { cleanupId, eventHistory, artifacts };
    await completeJob(config.writerPool, 'maintenance_cleanup_runs', 'cleanup_id', cleanupId, 'succeeded', details);
    return details;
  } catch (error) {
    await completeJob(
      config.writerPool, 'maintenance_cleanup_runs', 'cleanup_id', cleanupId,
      'failed', { cleanupId }, errorMessage(error),
    );
    throw error;
  }
}

export function createMaintenanceActivities(config: MaintenanceActivityConfig) {
  return {
    async runMaintenanceBackup(input: MaintenanceJobInput) {
      return runBackup(config, input);
    },
    async rehearseMaintenanceRestore(input: MaintenanceJobInput) {
      return rehearseRestore(config, input);
    },
    async runMaintenanceCleanup(input: MaintenanceJobInput) {
      return runCleanup(config, input);
    },
  };
}
