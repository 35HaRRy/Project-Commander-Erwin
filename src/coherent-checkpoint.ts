import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, readdir, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Pool } from 'pg';
import { readEncryptedArtifact, writeEncryptedArtifact } from './backup-artifact';
import { encryptedBackupFormat, exportEncryptedMemory, exportEncryptedPostgres, restorePostgresIntoEmptyTarget, type EncryptedManifest } from './maintenance-streaming';
import { assertQuiesced, captureQuiescedTemporalPersistence, restoreQuiescedTemporalPersistence, readPersistenceCheckpoint } from './temporal-persistence-checkpoint';
import type { MemoryRepositorySource } from './maintenance';

const hour = 60 * 60 * 1000;
export const coherentCheckpointIntervalMs = 23 * hour;
export const coherentCheckpointMaxAgeMs = 26 * hour;
const maxManifestBytes = 16 * 1024 * 1024;
type CaptureDate = { capturedAt: string };
function age(latest: CaptureDate | undefined, now: Date): number {
  const ms = Date.parse(latest?.capturedAt ?? '');
  const elapsed = now.getTime() - ms;
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : Infinity;
}
export const coherentCheckpointDue = (latest: CaptureDate | undefined, now: Date) => age(latest, now) >= coherentCheckpointIntervalMs;
export const coherentCheckpointStale = (latest: CaptureDate | undefined, now: Date) => age(latest, now) >= coherentCheckpointMaxAgeMs;

/** This capability belongs to an independently controlled coordinator, NOT to
 * a Temporal activity. The provider must acquire a real, exclusive, all-writer
 * fence, hold it through the callback and release it in finally. Merely polling
 * pg_stat_activity, or setting an application flag, cannot provide a fence. */
export interface CheckpointFence {
  withFence<T>(work: (assertHeld: () => Promise<void>) => Promise<T>): Promise<T>;
}
export async function runScheduledCheckpoint<T>(options: {
  latest: CaptureDate | undefined; readLatest?:()=>Promise<CaptureDate|undefined>; now: Date; nowAfterWait?:()=>Date; fence: CheckpointFence;
  capture: (assertHeld: () => Promise<void>) => Promise<T>;
}) {
  if (!coherentCheckpointDue(options.latest,options.now)) return { status:'not-due' as const };
  return options.fence.withFence(async assertHeld => {
    await assertHeld();
    if(options.readLatest&&!coherentCheckpointDue(await options.readLatest(),options.nowAfterWait?.()??new Date()))return {status:'not-due' as const};
    const checkpoint=await options.capture(assertHeld);
    return {status:'captured' as const,checkpoint};
  });
}

interface PairManifest {
  format:'coherent-checkpoint-v1'; checkpointId:string; capturedAt:string; completedAt:string;
  appDatabase:string; stateDatabase:string; visibilityDatabase:string;
  app:EncryptedManifest['postgres']; memory:EncryptedManifest['memory'];
  temporal:{checkpointId:string; stateTables:number; visibilityTables:number};
}
function validateId(id: string) {
  if (!/^paired-[a-f0-9]{32}$/.test(id)) throw new Error('Invalid paired checkpoint identity.');
}
function validateDatabases(...names:string[]) {
  if (new Set(names).size !== names.length || names.some(name=>!/^[a-z][a-z0-9_]{0,62}$/.test(name))) throw new Error('Valid distinct database identities required.');
}
const applicationId = (id:string) => id + '-application';
const temporalId = (id:string) => 'temporal-' + id.slice(7);

/** Capture all parts under the SAME external fence. Each DB snapshot and
 * memory stream is encrypted. Only publish the authenticated pair manifest
 * after the final fence check; partial directories are never usable evidence. */
export async function captureCoherentCheckpoint(input:{
  root:string; checkpointId:string; appPool:Pool; statePool:Pool; visibilityPool:Pool;
  appDatabase:string; stateDatabase:string; visibilityDatabase:string;
  key:Buffer; memoryRepositories:MemoryRepositorySource[]; assertFence:()=>Promise<void>;
}) {
  validateId(input.checkpointId);
  validateDatabases(input.appDatabase,input.stateDatabase,input.visibilityDatabase);
  if(path.basename(input.root)!==input.checkpointId)throw new Error('Pair directory identity mismatch.');
  const check = async () => {
    await input.assertFence();
    await assertQuiesced(input.appPool,input.appDatabase);
    await assertQuiesced(input.statePool,input.stateDatabase);
    await assertQuiesced(input.visibilityPool,input.visibilityDatabase);
    await input.assertFence();
  };
  await check();
  const capturedAt=new Date().toISOString();
  await mkdir(input.root,{mode:0o700});
  try {
    const appRoot=path.join(input.root,'application');
    const app=await exportEncryptedPostgres(input.appPool,appRoot,applicationId(input.checkpointId),input.key);
    await check();
    const memory=await exportEncryptedMemory(input.memoryRepositories,appRoot,applicationId(input.checkpointId),input.key);
    await check();
    const temporal=await captureQuiescedTemporalPersistence({root:path.join(input.root,'temporal'),checkpointId:temporalId(input.checkpointId),
      statePool:input.statePool,visibilityPool:input.visibilityPool,stateDatabase:input.stateDatabase,visibilityDatabase:input.visibilityDatabase,
      key:input.key,confirmedQuiesced:true});
    await check();
    const manifest:PairManifest={format:'coherent-checkpoint-v1',checkpointId:input.checkpointId,capturedAt,completedAt:new Date().toISOString(),
      appDatabase:input.appDatabase,stateDatabase:input.stateDatabase,visibilityDatabase:input.visibilityDatabase,app,memory,
      temporal:{checkpointId:temporal.checkpointId,stateTables:temporal.stateTables,visibilityTables:temporal.visibilityTables}};
    const serialized=JSON.stringify(manifest);
    if(Buffer.byteLength(serialized)>maxManifestBytes)throw new Error('Pair manifest exceeds limit.');
    const pending=path.join(input.root,'pair.pending.gz.enc');
    await writeEncryptedArtifact(pending,[serialized],input.key,input.checkpointId+'/pair');
    // Publish only after the last fence check; the lease remains held by the caller.
    await check();
    await rename(pending,path.join(input.root,'pair.json.gz.enc'));
    return {checkpointId:input.checkpointId,capturedAt,completedAt:manifest.completedAt,
      applicationTables:Object.keys(app.tables).length,memoryFiles:memory.files.length,stateTables:temporal.stateTables,visibilityTables:temporal.visibilityTables};
  }catch(error){
    await rm(input.root,{recursive:true,force:true}).catch(()=>undefined);
    throw error;
  }
}
export async function readCoherentManifest(root:string,id:string,key:Buffer):Promise<PairManifest>{
  validateId(id);
  if(path.basename(root)!==id)throw new Error('Pair directory identity mismatch.');
  let bytes=0;
  const chunks:Buffer[]=[];
  for await(const chunk of readEncryptedArtifact(path.join(root,'pair.json.gz.enc'),key,id+'/pair')){
    bytes+=chunk.length;
    if(bytes>maxManifestBytes)throw new Error('Pair manifest exceeds limit.');
    chunks.push(chunk);
  }
  const manifest=JSON.parse(Buffer.concat(chunks).toString('utf8')) as PairManifest;
  if(manifest.format!=='coherent-checkpoint-v1'||manifest.checkpointId!==id||manifest.temporal.checkpointId!==temporalId(id)
    ||!Number.isFinite(Date.parse(manifest.capturedAt))||!Number.isFinite(Date.parse(manifest.completedAt))
    ||Date.parse(manifest.completedAt)<Date.parse(manifest.capturedAt))throw new Error('Pair manifest mismatch.');
  validateDatabases(manifest.appDatabase,manifest.stateDatabase,manifest.visibilityDatabase);
  return manifest;
}
// Check the presence/size of all declared encrypted artifacts. Full AEAD/digest
// verification of data streams occurs during an isolated rehearsal/restore.
async function verifyPairInventory(root:string,manifest:PairManifest,key:Buffer){
  const check=async(file:string,encryptedBytes:number)=>{
    const info=await lstat(file);
    if(!info.isFile()||!Number.isSafeInteger(encryptedBytes)||encryptedBytes<=0||info.size!==encryptedBytes)throw new Error('Incomplete checkpoint inventory.');
  };
  const tables=async(base:string,metadata:EncryptedManifest['postgres'])=>{
    for(const [name,entry] of Object.entries(metadata.tables)){
      if(!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name)||entry.file!==`postgres/${name}.jsonl.gz.enc`)throw new Error('Invalid checkpoint artifact.');
      await check(path.join(base,entry.file),entry.encryptedBytes);
    }
  };
  await tables(path.join(root,'application'),manifest.app);
  for(const [index,file] of manifest.memory.files.entries()){
    if(file.file!==`memory/${index}.gz.enc`)throw new Error('Invalid memory artifact.');
    await check(path.join(root,'application',file.file),file.encryptedBytes);
  }
  const temporal=await readPersistenceCheckpoint(path.join(root,'temporal'),manifest.temporal.checkpointId,key);
  if(temporal.stateDatabase!==manifest.stateDatabase||temporal.visibilityDatabase!==manifest.visibilityDatabase
    ||Object.keys(temporal.state.tables).length!==manifest.temporal.stateTables
    ||Object.keys(temporal.visibility.tables).length!==manifest.temporal.visibilityTables)throw new Error('Paired persistence inventory mismatch.');
  await tables(path.join(root,'temporal','state'),temporal.state);
  await tables(path.join(root,'temporal','visibility'),temporal.visibility);
}
export async function latestCoherentCheckpoint(root:string,key:Buffer,now=new Date()){
  let entries;
  try{entries=await readdir(root,{withFileTypes:true});}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
  let latest:{checkpointId:string;capturedAt:string;completedAt:string}|undefined;
  for(const entry of entries){
    if(!entry.isDirectory()||!/^paired-[a-f0-9]{32}$/.test(entry.name))continue;
    try{
      const manifest=await readCoherentManifest(path.join(root,entry.name),entry.name,key);
      if(Date.parse(manifest.completedAt)>now.getTime())continue;
      await verifyPairInventory(path.join(root,entry.name),manifest,key);
      if(!latest||Date.parse(manifest.capturedAt)>Date.parse(latest.capturedAt))latest={checkpointId:manifest.checkpointId,capturedAt:manifest.capturedAt,completedAt:manifest.completedAt};
    }catch{/* Incomplete or unverifiable pairs cannot reset the RPO clock. */}
  }
  return latest;
}
/** A failed external capture is reported only as a bounded, authenticated
 * opaque attempt marker. No source name, credentials or error text. */
export async function recordCoherentCheckpointFailure(root:string,id:string,key:Buffer,now=new Date()){
  validateId(id);
  await writeEncryptedArtifact(path.join(root,id+'-failure.gz.enc'),[JSON.stringify({checkpointId:id,failedAt:now.toISOString()})],key,id+'/failure');
}
async function readFailure(root:string,name:string,key:Buffer){
  const id=name.slice(0,-'-failure.gz.enc'.length);
  validateId(id);
  let bytes=0;
  const chunks:Buffer[]=[];
  for await(const chunk of readEncryptedArtifact(path.join(root,name),key,id+'/failure')){
    bytes+=chunk.length;
    if(bytes>4096)throw new Error('Failure marker exceeds limit.');
    chunks.push(chunk);
  }
  const result=JSON.parse(Buffer.concat(chunks).toString('utf8')) as {checkpointId:string;failedAt:string};
  if(result.checkpointId!==id||!Number.isFinite(Date.parse(result.failedAt)))throw new Error('Failure marker mismatch.');
  return result;
}
export async function recentCoherentCheckpointFailures(root:string,key:Buffer,now=new Date()){
  let entries;
  try{entries=await readdir(root,{withFileTypes:true});}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
  const results:{checkpointId:string;failedAt:string}[]=[];
  for(const entry of entries){
    if(!entry.isFile()||!/^paired-[a-f0-9]{32}-failure\.gz\.enc$/.test(entry.name))continue;
    try{
      const result=await readFailure(root,entry.name,key);
      const elapsed=now.getTime()-Date.parse(result.failedAt);
      if(elapsed>=0&&elapsed<=48*hour)results.push(result);
    }catch{/* Ignore forged or corrupt markers. */}
  }
  return results;
}
/** Retain authenticated complete pairs under the same 35-day/13-month policy.
 * Never silently remove unknown, incomplete, or corrupt evidence. */
export async function removeExpiredCoherentCheckpoints(root:string,key:Buffer,now:Date){
  let entries;
  try{entries=await readdir(root,{withFileTypes:true});}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return 0;throw error;}
  let removed=0;
  for(const entry of entries){
    if(entry.isFile()&&/^paired-[a-f0-9]{32}-failure\.gz\.enc$/.test(entry.name)){
      try{
        const marker=await readFailure(root,entry.name,key);
        if(now.getTime()-Date.parse(marker.failedAt)>35*24*hour)await rm(path.join(root,entry.name));
      }catch{/* Preserve unverifiable reports. */}
      continue;
    }
    if(!entry.isDirectory()||!/^paired-[a-f0-9]{32}$/.test(entry.name))continue;
    const directory=path.join(root,entry.name);
    let manifest:PairManifest;
    try{manifest=await readCoherentManifest(directory,entry.name,key);await verifyPairInventory(directory,manifest,key);}catch{continue;}
    const complete=Date.parse(manifest.completedAt);
    const retentionDays=new Date(manifest.capturedAt).getUTCDate()===1?397:35;
    if(now.getTime()-complete>retentionDays*24*hour){await rm(directory,{recursive:true,force:true});removed++;}
  }
  return removed;
}
function isolatedManifest(checkpointId:string, app:PairManifest['app']):EncryptedManifest{
  return {format:encryptedBackupFormat,backupId:applicationId(checkpointId),startedAt:'',completedAt:'',postgres:app,
    temporal:{namespace:'',file:'',rowCount:0,executionCount:0,eventCount:0,plaintextBytes:0,encryptedBytes:0,sha256:''},
    memory:{repositories:[],directories:[],files:[]}};
}
/** Restore only into fresh isolated targets. No service is started by this
 * function. On any failure discard/reprepare ALL three targets as a pair. */
export async function restoreCoherentCheckpoint(input:{
  root:string; checkpointId:string; key:Buffer; outputDirectory:string;
  appPool:Pool;statePool:Pool;visibilityPool:Pool;appTarget:string;stateTarget:string;visibilityTarget:string;
}){
  const manifest=await readCoherentManifest(input.root,input.checkpointId,input.key);
  validateDatabases(input.appTarget,input.stateTarget,input.visibilityTarget);
  const sourceNames=new Set([manifest.appDatabase,manifest.stateDatabase,manifest.visibilityDatabase]);
  for(const name of [input.appTarget,input.stateTarget,input.visibilityTarget]){
    if(!/^erwin_restore_[a-z0-9_]{1,40}$/.test(name)||sourceNames.has(name))throw new Error('Distinct isolated restore targets required.');
  }
  const output=path.join(await realpath(path.dirname(input.outputDirectory)),path.basename(input.outputDirectory));
  const source=await realpath(input.root);
  if(output===source||output.startsWith(source+path.sep)||source.startsWith(output+path.sep))throw new Error('Restore output overlaps checkpoint.');
  await assertQuiesced(input.appPool,input.appTarget);
  await assertQuiesced(input.statePool,input.stateTarget);
  await assertQuiesced(input.visibilityPool,input.visibilityTarget);
  await verifyPairInventory(source,manifest,input.key);
  const start=Date.now();
  // Memory recovery stages files before any DB commits; no output directory overwrite.
  await mkdir(output,{mode:0o700});
  let completed=false;
  try{
    const safe=(repository:string,relative?:string)=>{
      if(!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(repository)
        ||(relative!==undefined&&(relative.includes('\\')||relative.split('/').some(part=>!part||part==='.'||part==='..'))))throw new Error('Invalid memory recovery path.');
      return path.join(output,'memory',repository,...(relative?.split('/')??[]));
    };
    for(const repository of manifest.memory.repositories)await mkdir(safe(repository),{recursive:true,mode:0o700});
    for(const directory of manifest.memory.directories)await mkdir(safe(directory.repository,directory.relative),{recursive:true,mode:0o700});
    for(const [index,file] of manifest.memory.files.entries()){
      if(file.file!==`memory/${index}.gz.enc`)throw new Error('Invalid memory artifact.');
      const destination=safe(file.repository,file.relative);
      await mkdir(path.dirname(destination),{recursive:true,mode:0o700});
      const hash=createHash('sha256');let bytes=0;
      await pipeline(Readable.from(readEncryptedArtifact(path.join(input.root,'application',file.file),input.key,applicationId(input.checkpointId)+'/'+file.file)),
        new Transform({transform(chunk:Buffer,_encoding,callback){hash.update(chunk);bytes+=chunk.length;if(bytes>file.plaintextBytes)callback(new Error('Memory restoration length exceeded'));else callback(null,chunk);}}),
        createWriteStream(destination,{flags:'wx',mode:0o600}));
      if(bytes!==file.plaintextBytes||hash.digest('hex')!==file.sha256)throw new Error('Memory restoration mismatch.');
    }
    const app=await restorePostgresIntoEmptyTarget(input.appPool,input.appTarget,path.join(input.root,'application'),isolatedManifest(input.checkpointId,manifest.app),input.key);
    const temporal=await restoreQuiescedTemporalPersistence({root:path.join(input.root,'temporal'),checkpointId:manifest.temporal.checkpointId,
      statePool:input.statePool,visibilityPool:input.visibilityPool,stateTarget:input.stateTarget,visibilityTarget:input.visibilityTarget,key:input.key});
    completed=true;
    return {checkpointId:input.checkpointId,capturedAt:manifest.capturedAt,verifiedAt:new Date().toISOString(),durationMs:Date.now()-start,app,temporal,memoryFiles:manifest.memory.files.length};
  }finally{if(!completed)await rm(output,{recursive:true,force:true});}
}
