import type { Client } from '@temporalio/client';
import type { Pool, PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, opendir, open } from 'node:fs/promises';
import path from 'node:path';
import { readArtifactJsonl, readEncryptedArtifact, writeEncryptedArtifact, type EncryptedArtifactMetadata } from './backup-artifact';
import { resolveExportLimits } from './db-pool';
import type { MemoryRepositorySource } from './maintenance';

export const encryptedBackupFormat = 'encrypted-jsonl-v2';
const maxManifestBytes = 16 * 1024 * 1024;
const maxRecordBytes = 16 * 1024 * 1024;
interface StreamMetadata extends EncryptedArtifactMetadata { file: string; rowCount: number }
interface MemoryFile extends EncryptedArtifactMetadata { repository: string; relative: string; file: string }
export interface EncryptedManifest {
  format: typeof encryptedBackupFormat;
  backupId: string;
  startedAt: string;
  completedAt: string;
  postgres: { tables: Record<string, StreamMetadata>; sequences: Record<string, { lastValue: string; isCalled: boolean }> };
  temporal: StreamMetadata & { namespace: string; executionCount: number; eventCount: number };
  memory: { repositories: string[]; directories: { repository: string; relative: string }[]; files: MemoryFile[] };
}

function identifier(input: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(input)) throw new Error('Invalid backup table identifier.');
  return '"' + input + '"';
}
function safeName(input: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(input)) throw new Error('Invalid backup artifact identity.');
  return input;
}
function safeRelative(input: string): string {
  if (input.includes('\\') || input.split('/').some(segment => !segment || segment === '.' || segment === '..')) throw new Error('Invalid backup artifact path.');
  return input;
}
function encodeRecord(value: unknown): string {
  return boundedLine(JSON.stringify(value, (_key, item: unknown) => typeof item === 'bigint' ? item.toString() : item));
}
function boundedLine(value: string): string {
  if (value.includes('\n') || Buffer.byteLength(value) > maxRecordBytes) throw new Error('Backup JSONL record exceeds limit.');
  return value + '\n';
}
function streamIdentity(backupId: string, file: string): string {
  return safeName(backupId) + '/' + safeRelative(file);
}

export async function exportEncryptedPostgres(pool: Pool, root: string, backupId: string, key: Buffer): Promise<EncryptedManifest['postgres']> {
  const client = await pool.connect();
  const limits = resolveExportLimits();
  let connectionError: Error | undefined;
  const onError = (error: Error) => { connectionError = error; };
  client.on('error', onError);
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query(`SET LOCAL statement_timeout = ${limits.statementTimeoutMs}`);
    await client.query(`SET LOCAL idle_in_transaction_session_timeout = ${limits.idleInTransactionSessionTimeoutMs}`);
    const tables = await client.query<{ table_name: string }>(`SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`);
    const metadata: Record<string, StreamMetadata> = Object.create(null) as Record<string, StreamMetadata>;
    for (const { table_name: table } of tables.rows) {
      if (connectionError) throw connectionError;
      const file = `postgres/${table}.jsonl.gz.enc`;
      let rowCount = 0;
      async function* rows() {
        // Cast to text so JS never truncates PostgreSQL bigint/numeric columns.
        await client.query(`DECLARE backup_rows NO SCROLL CURSOR FOR SELECT CASE WHEN octet_length(row_to_json(t)::jsonb::text) <= ${maxRecordBytes} THEN row_to_json(t)::jsonb::text ELSE NULL END AS row FROM public.${identifier(table)} t`);
        for (;;) {
          if (connectionError) throw connectionError;
          const page = await client.query<{ row: string }>('FETCH 8 FROM backup_rows');
          if (!page.rows.length) break;
          for (const { row } of page.rows) {
            if (typeof row !== 'string') throw new Error('Invalid PostgreSQL export row.');
            rowCount++;
            yield boundedLine(row);
          }
        }
        await client.query('CLOSE backup_rows');
      }
      metadata[table] = { file, rowCount: 0, ...await writeEncryptedArtifact(path.join(root, file), rows(), key, streamIdentity(backupId, file)) };
      metadata[table].rowCount = rowCount;
    }
    const sequenceNames = await client.query<{ sequencename: string }>("SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' ORDER BY sequencename");
    const sequences: EncryptedManifest['postgres']['sequences'] = Object.create(null) as EncryptedManifest['postgres']['sequences'];
    for (const { sequencename } of sequenceNames.rows) {
      const state = (await client.query<{ last_value: string; is_called: boolean }>(
        `SELECT last_value::text,is_called FROM public.${identifier(sequencename)}`)).rows[0];
      if (!state || !/^-?[0-9]+$/.test(state.last_value)) throw new Error('Invalid backup sequence state.');
      sequences[sequencename] = { lastValue: state.last_value, isCalled: state.is_called };
    }
    if (connectionError) throw connectionError;
    await client.query('COMMIT');
    return { tables: metadata, sequences };
  } catch (error) {
    if (!connectionError) await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.off('error', onError);
    client.release(connectionError);
  }
}

export async function exportEncryptedTemporal(client: Client, root: string, backupId: string, key: Buffer): Promise<EncryptedManifest['temporal']> {
  const namespace = client.options.namespace;
  const file = 'temporal/history.jsonl.gz.enc';
  let executionCount = 0, eventCount = 0, rowCount = 0;
  async function* records() {
    for await (const info of client.workflow.list({ pageSize: 100 })) {
      // Visibility is eventually consistent and commonly reports zero history
      // length for a RUNNING execution. It is only a Run enumerator. Pin an
      // authoritative execution description and fetch the first history page
      // regardless of that visibility value.
      const described=await client.workflow.getHandle(info.workflowId,info.runId).describe();
      if(described.workflowId!==info.workflowId||described.runId!==info.runId)throw new Error('Temporal execution identity mismatch.');
      const historyRequest={namespace,execution:{workflowId:info.workflowId,runId:info.runId},maximumPageSize:100,waitNewEvent:false};
      let response=await client.workflowService.getWorkflowExecutionHistory(historyRequest);
      let bound=described.historyLength;
      if(!Number.isSafeInteger(bound)||bound<0)throw new Error('Invalid authoritative Temporal history length.');
      if(bound===0){
        // A just-created or incompatible server may still report zero in
        // Describe. A complete first response can establish a real prefix;
        // never silently turn an unknown paged history into an empty archive.
        if(!response.history?.events?.length||response.nextPageToken?.length)throw new Error('Authoritative Temporal history prefix unavailable.');
        bound=response.history.events.length;
      }
      executionCount++;
      rowCount++;
      yield encodeRecord({ kind:'execution',workflowId:info.workflowId,runId:info.runId,type:described.type,
        taskQueue:described.taskQueue,status:described.status,historyLength:bound,
        startTime:described.startTime,closeTime:described.closeTime });
      let count=0, pages=0;
      let previousToken:Uint8Array|undefined;
      while(count<bound){
        if(++pages>bound+100)throw new Error('Temporal history pagination made no bounded progress.');
        for(const event of response.history?.events??[]){
          if(count>=bound)break;
          if(String(event.eventId)!==String(count+1))throw new Error('Temporal history prefix is not contiguous.');
          count++;eventCount++;rowCount++;
          yield encodeRecord({kind:'event',workflowId:info.workflowId,runId:info.runId,event});
        }
        if(count>=bound)break;
        const nextPageToken=response.nextPageToken;
        if(!nextPageToken?.length||(previousToken&&Buffer.from(previousToken).equals(Buffer.from(nextPageToken))))throw new Error('Temporal history prefix unavailable.');
        previousToken=nextPageToken;
        response=await client.workflowService.getWorkflowExecutionHistory({...historyRequest,nextPageToken});
      }
    }
  }
  const artifact = await writeEncryptedArtifact(path.join(root, file), records(), key, streamIdentity(backupId, file));
  return { ...artifact, file, rowCount, namespace, executionCount, eventCount };
}

async function* walk(root: string, relative = ''): AsyncGenerator<{relative:string;directory:boolean}> {
  const entries = await opendir(path.join(root, relative));
  for await (const entry of entries) {
    const child = relative ? relative + '/' + entry.name : entry.name;
    if (entry.isDirectory()) {
      yield {relative:child,directory:true};
      yield* walk(root, child);
    } else if (entry.isFile()) yield {relative:child,directory:false};
    else throw new Error('Unsupported memory repository entry.');
  }
}
async function* readMemoryFile(file:string):AsyncGenerator<Buffer> {
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    if(!(await handle.stat()).isFile())throw new Error('Memory entry changed during export.');
    for await(const chunk of handle.createReadStream({autoClose:false}))yield chunk as Buffer;
  }finally{await handle.close();}
}
export async function exportEncryptedMemory(repositories: MemoryRepositorySource[], root: string, backupId: string, key: Buffer): Promise<EncryptedManifest['memory']> {
  const files: MemoryFile[] = [];
  const directories: EncryptedManifest['memory']['directories'] = [];
  const names = new Set<string>();
  for (const repo of repositories) {
    const repository = safeName(repo.name);
    if (names.has(repository)) throw new Error('Duplicate memory repository name.');
    names.add(repository);
    if (!(await lstat(repo.path)).isDirectory()) throw new Error('Invalid memory repository root.');
    for await (const item of walk(repo.path)) {
      if (files.length + directories.length >= 100_000) throw new Error('Backup manifest file count exceeds limit.');
      const relative=safeRelative(item.relative);
      if(item.directory){directories.push({repository,relative});continue;}
      const file = `memory/${files.length}.gz.enc`;
      files.push({ repository, relative, file,
        ...await writeEncryptedArtifact(path.join(root, file), readMemoryFile(path.join(repo.path,relative)), key, streamIdentity(backupId, file)) });
    }
  }
  return { repositories:[...names],directories,files };
}
export async function writeEncryptedManifest(root: string, manifest: EncryptedManifest, key: Buffer): Promise<EncryptedArtifactMetadata> {
  const data = JSON.stringify(manifest);
  if (Buffer.byteLength(data) > maxManifestBytes) throw new Error('Backup manifest exceeds limit.');
  return writeEncryptedArtifact(path.join(root, 'manifest.json.gz.enc'), [data], key, streamIdentity(manifest.backupId, 'manifest.json.gz.enc'));
}
export async function readEncryptedManifest(root: string, backupId: string, key: Buffer): Promise<EncryptedManifest> {
  const source = readEncryptedArtifact(path.join(root, 'manifest.json.gz.enc'), key, streamIdentity(backupId, 'manifest.json.gz.enc'));
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of source) {
    bytes += chunk.length;
    if (bytes > maxManifestBytes) throw new Error('Backup manifest exceeds limit.');
    chunks.push(chunk);
  }
  const manifest = JSON.parse(Buffer.concat(chunks).toString('utf8')) as EncryptedManifest;
  if (manifest.format !== encryptedBackupFormat || manifest.backupId !== backupId) throw new Error('Backup manifest mismatch.');
  return manifest;
}

async function verifyRows(client: PoolClient, schema: string, root: string, manifest: EncryptedManifest, key: Buffer, metadata: StreamMetadata, name: string) {
  const digest = createHash('sha256');
  let rowCount = 0;
  for await (const line of readArtifactJsonl(readEncryptedArtifact(path.join(root, metadata.file), key, streamIdentity(manifest.backupId, metadata.file)),maxRecordBytes)) {
    if (rowCount >= metadata.rowCount) throw new Error('Backup stream exceeds manifest count.');
    // Store exact text to preserve numeric precision, while PostgreSQL validates JSON.
    await client.query(`INSERT INTO pg_temp.${identifier(schema)} (object_name,row_index,row_data)
      SELECT $1::text,$2::bigint,$3::text WHERE jsonb_typeof(($3::text)::jsonb) IS NOT NULL`, [name, rowCount++, line]);
    digest.update(line + '\n');
  }
  if (rowCount !== metadata.rowCount || digest.digest('hex') !== metadata.sha256) throw new Error('Backup stream verification failed.');
  const restoredDigest = createHash('sha256');
  let restoredRows = 0;
  // A transaction is required for the cursor and ensures invalid data never commits.
  await client.query(`DECLARE restored_stream_cursor NO SCROLL CURSOR FOR SELECT row_data
    FROM pg_temp.${identifier(schema)} WHERE object_name = ${quoteLiteral(name)} ORDER BY row_index`);
  for (;;) {
    const result = await client.query<{ row_data: string }>('FETCH 8 FROM restored_stream_cursor');
    if (!result.rows.length) break;
    for (const row of result.rows) { restoredDigest.update(row.row_data + '\n'); restoredRows++; }
  }
  await client.query('CLOSE restored_stream_cursor');
  if (restoredRows !== rowCount || restoredDigest.digest('hex') !== metadata.sha256) throw new Error('Restored stream verification failed.');
}
function quoteLiteral(input: string): string {
  return "'" + input.replaceAll("'", "''") + "'";
}
export async function verifyEncryptedBackup(client: PoolClient, schema: string, root: string, manifest: EncryptedManifest, key: Buffer) {
  await client.query('BEGIN');
  try {
    await client.query(`CREATE TEMP TABLE ${identifier(schema)} (
      object_name text NOT NULL,row_index bigint NOT NULL,row_data text NOT NULL, PRIMARY KEY(object_name,row_index)) ON COMMIT DROP`);
    for (const [table, metadata] of Object.entries(manifest.postgres.tables)) {
      identifier(table);
      if (metadata.file !== `postgres/${table}.jsonl.gz.enc`) throw new Error('Invalid PostgreSQL artifact path.');
      await verifyRows(client, schema, root, manifest, key, metadata, 'postgres/' + table);
    }
    if (manifest.temporal.file !== 'temporal/history.jsonl.gz.enc') throw new Error('Invalid Temporal artifact path.');
    await verifyRows(client, schema, root, manifest, key, manifest.temporal, 'temporal/history');
    for (const name of manifest.memory.repositories) safeName(name);
    for (const directory of manifest.memory.directories) { safeName(directory.repository); safeRelative(directory.relative); }
    let filesChecked = 0;
    for (const item of manifest.memory.files) {
      safeName(item.repository);
      safeRelative(item.relative);
      if (item.file !== `memory/${filesChecked}.gz.enc`) throw new Error('Invalid memory artifact path.');
      const digest = createHash('sha256');
      let bytes = 0;
      for await (const chunk of readEncryptedArtifact(path.join(root,item.file), key, streamIdentity(manifest.backupId,item.file))) {
        digest.update(chunk);
        bytes += chunk.length;
        if (bytes > item.plaintextBytes) throw new Error('Memory stream exceeds manifest length.');
      }
      if (digest.digest('hex') !== item.sha256 || bytes !== item.plaintextBytes) throw new Error('Memory stream verification failed.');
      filesChecked++;
    }
    // Rehearsal never retains plaintext rows in the actual database.
    await client.query('ROLLBACK');
    return { postgres: { tablesChecked: Object.keys(manifest.postgres.tables).length },
      temporal: { executionsChecked: manifest.temporal.executionCount, eventsChecked: manifest.temporal.eventCount },
      memory: { filesChecked } };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/** Actual terminal-only application data restore. Refuse any existing/non-empty
 * destination; the operator must provision a fresh isolated database with the
 * exact schema and no applications connected. Disable side-effect triggers
 * only within that verified target transaction, then recreate/validate FKs. */
export async function restorePostgresIntoEmptyTarget(pool: Pool, expectedDatabase: string, root: string, manifest: EncryptedManifest, key: Buffer) {
  if (!/^erwin_restore_[a-z0-9_]{1,40}$/.test(expectedDatabase)) throw new Error('Isolated recovery target name is required.');
  const client = await pool.connect();
  let rowsRestored = 0;
  try {
    const actual = (await client.query<{ name: string }>('SELECT current_database() AS name')).rows[0]?.name;
    if (actual !== expectedDatabase) throw new Error('Recovery database does not match explicit isolated target.');
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
    const otherConnections = (await client.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM pg_stat_activity WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()")).rows[0]?.count;
    if (otherConnections !== '0') throw new Error('Recovery target has other active connections.');
    const tableNames = Object.keys(manifest.postgres.tables).sort();
    const targetTables = (await client.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name")).rows.map(row => row.table_name);
    if (JSON.stringify(tableNames) !== JSON.stringify(targetTables.sort())) throw new Error('Recovery target schema does not match backup.');
    for (const table of tableNames) {
      const qualified = 'public.' + identifier(table);
      await client.query(`LOCK TABLE ${qualified} IN ACCESS EXCLUSIVE MODE`);
      if ((await client.query(`SELECT 1 FROM ${qualified} LIMIT 1`)).rows.length) throw new Error('Recovery target is not empty.');
    }
    const foreignKeys = (await client.query<{ table_name: string; constraint_name: string; definition: string }>(
      `SELECT c.relname AS table_name, p.conname AS constraint_name, pg_get_constraintdef(p.oid) AS definition
         FROM pg_constraint p JOIN pg_class c ON c.oid=p.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
         WHERE p.contype='f' AND n.nspname='public' ORDER BY c.relname,p.conname`)).rows;
    await client.query("SET LOCAL session_replication_role = 'replica'");
    for (const table of tableNames) {
      const qualified = 'public.' + identifier(table);
      const metadata = manifest.postgres.tables[table];
      if (metadata.file !== `postgres/${table}.jsonl.gz.enc`) throw new Error('Invalid PostgreSQL artifact path.');
      const columns = (await client.query<{ column_name: string; is_generated: string }>(
        `SELECT column_name,is_generated FROM information_schema.columns
         WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`,[table])).rows;
      const insertColumns = columns.filter(column => column.is_generated === 'NEVER').map(column => identifier(column.column_name));
      if (!insertColumns.length) throw new Error('Recovery table has no insertable columns.');
      const expectedKeys = columns.map(column => column.column_name).sort();
      const digest = createHash('sha256');
      let count = 0;
      for await (const line of readArtifactJsonl(readEncryptedArtifact(path.join(root, metadata.file), key, streamIdentity(manifest.backupId, metadata.file)),maxRecordBytes)) {
        if(count >= metadata.rowCount)throw new Error('PostgreSQL stream exceeds manifest count.');
        const value: unknown = JSON.parse(line);
        if (!value || typeof value !== 'object' || Array.isArray(value)
          || JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(expectedKeys)) throw new Error('Recovery row schema mismatch.');
        const inserted = await client.query<{ matches: boolean }>(
          `INSERT INTO ${qualified} AS restored (${insertColumns.join(',')}) OVERRIDING SYSTEM VALUE
          SELECT ${insertColumns.join(',')} FROM jsonb_populate_record(NULL::${qualified},$1::jsonb)
          RETURNING to_jsonb(restored) = $1::jsonb AS matches`,[line]);
        if (inserted.rowCount !== 1 || inserted.rows[0]?.matches !== true) throw new Error('Restored row validation failed.');
        digest.update(line + '\n');
        count++;
      }
      if (count !== metadata.rowCount || digest.digest('hex') !== metadata.sha256) throw new Error('PostgreSQL stream integrity mismatch.');
      rowsRestored += count;
    }
    // Recreate only target FK constraints from trusted target catalog metadata;
    // PostgreSQL scans and validates rows rather than trusting disabled triggers.
    await client.query("SET LOCAL session_replication_role = 'origin'");
    for (const constraint of foreignKeys) {
      const table = 'public.' + identifier(constraint.table_name);
      const name = identifier(constraint.constraint_name);
      await client.query(`ALTER TABLE ${table} DROP CONSTRAINT ${name}`);
      await client.query(`ALTER TABLE ${table} ADD CONSTRAINT ${name} ${constraint.definition}`);
      await client.query(`ALTER TABLE ${table} VALIDATE CONSTRAINT ${name}`);
    }
    const targetSequences = (await client.query<{ sequencename: string; increment_by: string; min_value: string; max_value: string; cycle: boolean }>(
      `SELECT sequencename,increment_by::text,min_value::text,max_value::text,cycle
         FROM pg_sequences WHERE schemaname='public' ORDER BY sequencename`)).rows;
    if (JSON.stringify(Object.keys(manifest.postgres.sequences).sort()) !== JSON.stringify(targetSequences.map(sequence => sequence.sequencename).sort())) {
      throw new Error('Recovery target sequence schema mismatch.');
    }
    for (const sequence of targetSequences) {
      const state = manifest.postgres.sequences[sequence.sequencename];
      let next = BigInt(state.lastValue) + (state.isCalled ? BigInt(sequence.increment_by) : 0n);
      const min = BigInt(sequence.min_value), max = BigInt(sequence.max_value);
      if (sequence.cycle) next = next > max ? min : next < min ? max : next;
      if (next > max || next < min) throw new Error('Recovery sequence exhausted or invalid.');
      // ALTER SEQUENCE RESTART is transactional unlike setval().
      await client.query(`ALTER SEQUENCE public.${identifier(sequence.sequencename)} RESTART WITH ${next.toString()}`);
    }
    await client.query('COMMIT');
    return { rowsRestored, tablesRestored: tableNames.length, sequencesRestored: targetSequences.length };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
