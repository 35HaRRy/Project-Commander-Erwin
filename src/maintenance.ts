import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { activityInfo } from '@temporalio/activity';
import type { Client } from '@temporalio/client';
import type { Pool, PoolClient } from 'pg';
import { digestIdentifier, type TelemetryExporter } from './telemetry';
import { copyBackupOffsiteIfFree, type OffsiteBackupAdapter } from './backup-artifact';
import { removeExpiredCoherentCheckpoints } from './coherent-checkpoint';
import { encryptedBackupFormat, exportEncryptedPostgres, exportEncryptedTemporal, exportEncryptedMemory,
  writeEncryptedManifest, readEncryptedManifest, verifyEncryptedBackup, type EncryptedManifest } from './maintenance-streaming';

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
  backupKey: Buffer;
  offsite?: OffsiteBackupAdapter;
  telemetry?: TelemetryExporter;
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
): Promise<boolean> {
  const result = await pool.query(
    `INSERT INTO ${table} (${idColumn}, workflow_id, trigger, status)
     VALUES ($1, $2, $3, 'running')
     ON CONFLICT DO NOTHING`,
    [id, workflowId ?? `manual/${id}`, trigger],
  );
  return result.rowCount === 1;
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

function jobId(prefix: string, workflowId: string | undefined): string {
  return `${prefix}-${sha256(workflowId ?? randomUUID()).slice(0, 32)}`;
}

async function runBackup(config: MaintenanceActivityConfig, input: MaintenanceJobInput) {
  const backupId = `${jobId('backup', input.workflowId)}-attempt-${activityInfo().attempt}`;
  const trigger = input.trigger ?? 'manual';
  await mkdir(config.backupRoot, { recursive: true });
  const claimed = await insertRunning(config.writerPool, 'maintenance_backup_runs', 'backup_id', backupId, input.workflowId, trigger);
  if (!claimed) {
    // A duplicate activity invocation cannot mutate the owning attempt's row
    // or files. Retries get a new attempt id from Temporal.
    const prior = (await config.writerPool.query<{status:string;details:unknown}>(
      'SELECT status,details FROM maintenance_backup_runs WHERE backup_id=$1',[backupId])).rows[0];
    if (prior?.status === 'succeeded') return prior.details;
    throw new Error('Backup attempt already claimed.');
  }
  const destination = path.join(config.backupRoot, backupId);
  let created = false;
  let finalized = false;
  try {
    requireSafeId(backupId, 'Backup id');
    if (await exists(destination)) {
      // A worker retry/duplicate may discover an earlier complete artifact.
      // Never overwrite it, even if its DB acknowledgement was lost.
      const prior = (await config.writerPool.query<{status:string;details:unknown}>(
        'SELECT status,details FROM maintenance_backup_runs WHERE backup_id=$1',[backupId])).rows[0];
      if(prior?.status==='succeeded')return prior.details;
      throw new Error('Backup attempt directory already exists.');
    }
    await mkdir(destination, { mode: 0o700 });
    created = true;
    const startedAt = new Date().toISOString();
    const postgres = await exportEncryptedPostgres(config.readerPool, destination, backupId, config.backupKey);
    const temporal = await exportEncryptedTemporal(config.temporal, destination, backupId, config.backupKey);
    const memory = await exportEncryptedMemory(config.memoryRepositories, destination, backupId, config.backupKey);
    const completedAt = new Date().toISOString();
    const manifest: EncryptedManifest = {
      format: encryptedBackupFormat, backupId, startedAt, completedAt, postgres, temporal, memory,
    };
    const manifestMetadata = await writeEncryptedManifest(destination, manifest, config.backupKey);
    let encryptedBytes = manifestMetadata.encryptedBytes + temporal.encryptedBytes
      + Object.values(postgres.tables).reduce((n, table) => n + table.encryptedBytes, 0)
      + memory.files.reduce((n, file) => n + file.encryptedBytes, 0);
    // The plaintext retention marker contains no record, source path, key or
    // file manifest. The actual manifest is authenticated and encrypted.
    await writeJson(path.join(destination, 'manifest.json'), {
      format: encryptedBackupFormat, policyVersion: maintenancePolicyVersion, backupId, startedAt, completedAt,
    });
    finalized = true;
    encryptedBytes += (await stat(path.join(destination,'manifest.json'))).size;
    const offsite = await copyBackupOffsiteIfFree({ adapter: config.offsite, directory: destination, backupId,
      encryptedBytes, artifacts: Object.keys(postgres.tables).length + memory.files.length + 3 });
    const details = {
      policyVersion: maintenancePolicyVersion,
      format: encryptedBackupFormat,
      backupId,
      encryptedBytes,
      storage: {
        local: 'succeeded', offsite: offsite.status,
        warning: offsite.warning,
      },
      postgres: { tablesChecked: Object.keys(postgres.tables).length,
        rows: Object.values(postgres.tables).reduce((n, table) => n + table.rowCount, 0) },
      temporal: { executionCount: temporal.executionCount, eventCount: temporal.eventCount },
      memory: { files: memory.files.length },
    };
    await completeJob(
      config.writerPool, 'maintenance_backup_runs', 'backup_id', backupId,
      'succeeded', details, undefined, destination,
    );
    return details;
  } catch {
    if (created && !finalized) await rm(destination, { recursive: true, force: true }).catch(() => undefined);
    await completeJob(
      config.writerPool, 'maintenance_backup_runs', 'backup_id', backupId,
      'failed', { backupId, storage: { local: finalized ? 'succeeded' : 'failed', offsite: 'unknown' } }, 'Backup attempt or reporting failed.', destination,
    );
    throw new Error('Backup export failed.');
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
  manifest: BackupManifest,
): Promise<number> {
  let checked = 0;
  for (const repository of manifest.memory.repositories) {
    requireSafeId(repository.name, 'Memory repository name');
    for (const file of repository.files) {
      const relative = requireSafeRelativePath(file.path, 'Memory repository file');
      const source = path.join(backupDirectory, 'memory', repository.name, ...relative.split('/'));
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(source)) hash.update(chunk);
      if (hash.digest('hex') !== file.sha256) {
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
    const manifest = await readJson<BackupManifest & { format?: string }>(path.join(backupDirectory, 'manifest.json')).catch(() => {
      throw new Error(`Backup ${backupId} not found or has no readable manifest.`);
    });
    if (manifest.backupId !== backupId || manifest.policyVersion !== maintenancePolicyVersion) {
      throw new Error(`Backup ${backupId} manifest does not match policy ${maintenancePolicyVersion}.`);
    }

    if (manifest.format === encryptedBackupFormat) {
      const encrypted = await readEncryptedManifest(backupDirectory, backupId, config.backupKey);
      const schema = rehearsalSchema(rehearsalId);
      const client = await config.writerPool.connect();
      const startedAt = Date.now();
      try {
          const representativeRecords = await verifyEncryptedBackup(client, schema, backupDirectory, encrypted, config.backupKey);
          const details = { rehearsalId, backupId, isolated: true, format: encryptedBackupFormat,
            representativeRecords, verifiedAt: new Date().toISOString(), durationMs: Date.now() - startedAt,
            assurance: 'isolated-logical-verification-only',
            temporalRecovery: 'History archive verification is not restoration of live Temporal persistence.' };
          await completeJob(config.writerPool, 'maintenance_restore_rehearsals', 'rehearsal_id', rehearsalId,
            'verified', details, undefined, undefined, backupId);
          return details;
      } finally {
        client.release();
      }
    }

    const schema = rehearsalSchema(rehearsalId);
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

      const filesChecked = await verifyMemoryRestore(backupDirectory, manifest);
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
  } catch {
    await completeJob(
      config.writerPool, 'maintenance_restore_rehearsals', 'rehearsal_id', rehearsalId,
      'failed', { rehearsalId, backupId, isolated: true }, 'Backup not found or restore verification failed.', undefined, backupId,
    );
    return { rehearsalId, backupId, status: 'failed', error: 'Backup not found or restore verification failed.' };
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

async function removeExpiredBackupArtifacts(root: string, key: Buffer): Promise<{ backupDirectoriesRemoved: number; rehearsalDirectoriesRemoved: number }> {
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
    let manifest: BackupManifest & { format?: string };
    try {
      manifest = await readJson<BackupManifest & { format?: string }>(manifestFile);
      if (manifest.format === encryptedBackupFormat) {
        const authenticated = await readEncryptedManifest(directory, entry.name, key);
        if (authenticated.completedAt !== manifest.completedAt) continue;
      }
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
    const artifacts = await removeExpiredBackupArtifacts(config.backupRoot, config.backupKey);
    const coherentCheckpointDirectoriesRemoved=await removeExpiredCoherentCheckpoints(config.backupRoot,config.backupKey,new Date());
    const details = { cleanupId, eventHistory, artifacts: {...artifacts,coherentCheckpointDirectoriesRemoved} };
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

export async function observeMaintenance<T>(telemetry: TelemetryExporter | undefined, name: 'backup' | 'restore-rehearsal' | 'cleanup' | 'backup-health',
  work: () => Promise<T>): Promise<T> {
  const started = Date.now();
  let failed = true;
  try {
    const result = await work();
    failed = Boolean(result && typeof result === 'object' && 'status' in result && result.status === 'failed');
    return result;
  } finally {
    // Installation-scoped jobs have no Task/Project/Run: never invent one.
    // No payload, artifact path, source row, credentials or raw error strings.
    try {
      const info = activityInfo();
      const workflowId = info.workflowExecution?.workflowId;
      const executionId = info.workflowExecution?.runId;
      if (telemetry?.enabled && workflowId && executionId) {
        const ended = Date.now();
        telemetry.enqueue({
          traceId: digestIdentifier(JSON.stringify(['maintenance',workflowId,executionId])),
          spanId: randomBytes(8).toString('hex'), name: 'maintenance.' + name, kind: 1,
          startTimeUnixNano: String(BigInt(started)*1_000_000n), endTimeUnixNano: String(BigInt(ended)*1_000_000n),
          attributes: [
            {key:'erwin.workflow_ref',value:{stringValue:digestIdentifier(workflowId)}},
            {key:'erwin.execution_ref',value:{stringValue:digestIdentifier(executionId)}},
            {key:'erwin.attempt',value:{intValue:String(info.attempt)}},
            {key:'erwin.duration_ms',value:{intValue:String(ended-started)}},
            {key:'erwin.outcome',value:{stringValue:failed?'failure':'success'}},
          ], status:{code:failed?2:1},
        });
      }
    } catch { /* telemetry is nonblocking */ }
  }
}

export function createMaintenanceActivities(config: MaintenanceActivityConfig) {
  return {
    async runMaintenanceBackup(input: MaintenanceJobInput) {
      return observeMaintenance(config.telemetry,'backup',() => runBackup(config,input));
    },
    async rehearseMaintenanceRestore(input: MaintenanceJobInput) {
      return observeMaintenance(config.telemetry,'restore-rehearsal',() => rehearseRestore(config,input));
    },
    async runMaintenanceCleanup(input: MaintenanceJobInput) {
      return observeMaintenance(config.telemetry,'cleanup',() => runCleanup(config,input));
    },
  };
}
