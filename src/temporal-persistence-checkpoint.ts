import type { Pool } from 'pg';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { readEncryptedArtifact, writeEncryptedArtifact } from './backup-artifact';
import { exportEncryptedPostgres, restorePostgresIntoEmptyTarget, encryptedBackupFormat, type EncryptedManifest } from './maintenance-streaming';

interface PersistenceCheckpoint {
  format: 'quiesced-temporal-persistence-v1';
  checkpointId: string;
  capturedAt: string;
  stateDatabase: string;
  visibilityDatabase: string;
  state: EncryptedManifest['postgres'];
  visibility: EncryptedManifest['postgres'];
}
function validateName(name: string): void {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(name)) throw new Error('Invalid persistence database identity.');
}
function validateCheckpointId(id: string): void {
  if (!/^temporal-[a-f0-9]{32}$/.test(id)) throw new Error('Invalid Temporal checkpoint identity.');
}
async function assertQuiesced(pool: Pool, expected: string): Promise<void> {
  const client = await pool.connect();
  try {
    const result = await client.query<{ name: string; connections: string }>(`SELECT current_database() AS name,
      (SELECT count(*)::text FROM pg_stat_activity WHERE datname=current_database()
      AND backend_type='client backend' AND pid<>pg_backend_pid()) AS connections`);
    if (result.rows[0]?.name !== expected || result.rows[0]?.connections !== '0') throw new Error('Temporal persistence source is not quiesced.');
  } finally { client.release(); }
}

/** Terminal-only checkpoint. All Temporal server nodes must be stopped and
 * fenced from reconnecting throughout both exports. Connection checks catch an
 * obvious violation, not an alternative to an operator/server-level fence. */
export async function captureQuiescedTemporalPersistence(input: {
  checkpointId: string; root: string; statePool: Pool; visibilityPool: Pool;
  stateDatabase: string; visibilityDatabase: string; key: Buffer; confirmedQuiesced: boolean;
}) {
  validateCheckpointId(input.checkpointId);
  validateName(input.stateDatabase); validateName(input.visibilityDatabase);
  if (!input.confirmedQuiesced || input.stateDatabase === input.visibilityDatabase) throw new Error('Explicit quiesced distinct persistence sources required.');
  await assertQuiesced(input.statePool,input.stateDatabase);
  await assertQuiesced(input.visibilityPool,input.visibilityDatabase);
  // Only remove a directory created by this invocation on failure.
  await mkdir(input.root, { mode:0o700 });
  try {
    const state = await exportEncryptedPostgres(input.statePool,path.join(input.root,'state'),input.checkpointId+'-state',input.key);
    await assertQuiesced(input.statePool,input.stateDatabase);
    const visibility = await exportEncryptedPostgres(input.visibilityPool,path.join(input.root,'visibility'),input.checkpointId+'-visibility',input.key);
    await assertQuiesced(input.statePool,input.stateDatabase);
    await assertQuiesced(input.visibilityPool,input.visibilityDatabase);
    const checkpoint: PersistenceCheckpoint = { format:'quiesced-temporal-persistence-v1', checkpointId:input.checkpointId,
      capturedAt:new Date().toISOString(), stateDatabase:input.stateDatabase, visibilityDatabase:input.visibilityDatabase, state, visibility };
    const serialized=JSON.stringify(checkpoint);
    if (Buffer.byteLength(serialized)>16*1024*1024) throw new Error('Persistence checkpoint metadata exceeds limit.');
    await writeEncryptedArtifact(path.join(input.root,'checkpoint.json.gz.enc'),[serialized],input.key,input.checkpointId+'/checkpoint');
    return { checkpointId:input.checkpointId,capturedAt:checkpoint.capturedAt,
      stateTables:Object.keys(state.tables).length,visibilityTables:Object.keys(visibility.tables).length };
  } catch(error) {
    await rm(input.root,{ recursive:true,force:true }).catch(()=>undefined);
    throw error;
  }
}
async function loadCheckpoint(root:string,id:string,key:Buffer):Promise<PersistenceCheckpoint> {
  validateCheckpointId(id);
  const chunks:Buffer[]=[];
  let bytes=0;
  for await(const chunk of readEncryptedArtifact(path.join(root,'checkpoint.json.gz.enc'),key,id+'/checkpoint')){
    bytes+=chunk.length;
    if(bytes>16*1024*1024)throw new Error('Persistence checkpoint metadata exceeds limit.');
    chunks.push(chunk);
  }
  const result=JSON.parse(Buffer.concat(chunks).toString('utf8')) as PersistenceCheckpoint;
  if(result.format!=='quiesced-temporal-persistence-v1'||result.checkpointId!==id)throw new Error('Persistence checkpoint identity mismatch.');
  return result;
}
function logicalManifest(id:string,postgres:EncryptedManifest['postgres']):EncryptedManifest {
  // PostgreSQL restore only consumes the authenticated postgres section.
  return {format:encryptedBackupFormat,backupId:id,startedAt:'',completedAt:'',postgres,
    temporal:{file:'',namespace:'',rowCount:0,executionCount:0,eventCount:0,sha256:'',plaintextBytes:0,encryptedBytes:0},memory:{repositories:[],directories:[],files:[]}};
}
export async function restoreQuiescedTemporalPersistence(input:{
  checkpointId:string; root:string; statePool:Pool; visibilityPool:Pool; stateTarget:string; visibilityTarget:string; key:Buffer;
}) {
  if (!/^erwin_restore_[a-z0-9_]{1,40}$/.test(input.stateTarget) || !/^erwin_restore_[a-z0-9_]{1,40}$/.test(input.visibilityTarget)
    || input.stateTarget===input.visibilityTarget)throw new Error('Distinct isolated restore targets required.');
  const checkpoint=await loadCheckpoint(input.root,input.checkpointId,input.key);
  const state=await restorePostgresIntoEmptyTarget(input.statePool,input.stateTarget,path.join(input.root,'state'),
    logicalManifest(input.checkpointId+'-state',checkpoint.state),input.key);
  // If the second target fails, the first remains isolated but must not be
  // started. Operator must discard both prepared targets and retry together.
  const visibility=await restorePostgresIntoEmptyTarget(input.visibilityPool,input.visibilityTarget,path.join(input.root,'visibility'),
    logicalManifest(input.checkpointId+'-visibility',checkpoint.visibility),input.key);
  return {checkpointId:input.checkpointId,state,visibility,verifiedAt:new Date().toISOString()};
}
