import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';
import type { MemoryRepositorySource } from './maintenance';
import { captureCoherentCheckpoint, coherentCheckpointDue, latestCoherentCheckpoint, recordCoherentCheckpointFailure } from './coherent-checkpoint';

export type WriterKind='intake'|'application'|'memory'|'temporal';
export interface RegisteredWriter {id:string;kind:WriterKind}
export interface DowntimePlan {
  installationId:string;
  writers:RegisteredWriter[];
  sourceDatabases:string[];
}
export interface LifecycleSnapshot {
  installationId:string;
  writers:(RegisteredWriter&{running:boolean})[];
  intakeOpen:boolean;
}
export interface DatabaseAdmissionState {name:string;oid:number;clusterIdentifier:string;allowConnections:boolean}
export class CheckpointCoordinatorBusy extends Error {}
export interface ApprovedDowntimeWindow {
  installationId:string; windowId:string; startsAt:string; endsAt:string;
}
export interface DowntimeIntent {
  version:1;
  operationId:string;
  installationId:string;
  windowId:string;
  snapshot:LifecycleSnapshot;
  databases:DatabaseAdmissionState[];
}
export interface DowntimeJournal {
  read():Promise<DowntimeIntent|undefined>;
  create(intent:DowntimeIntent):Promise<void>;
  clear(operationId:string):Promise<void>;
}
/**
 * Installation-specific, independently authorized management plane. This is
 * not a generic shell-command adapter. It must know the complete inventory,
 * drain intake and in-flight writes, stop only previously registered writers,
 * prevent restarts (including external memory writers), and maintain a
 * continuous exclusive fence. assertFenced must prove the same lease has
 * remained held, not merely that the services happen to be stopped now.
 * Recovery methods are idempotent and restore only states recorded in the
 * immutable journal, never indiscriminately start service fleets.
 */
export interface DowntimeLifecycle {
  snapshot():Promise<LifecycleSnapshot>;
  closeIntakeAndDrain(snapshot:LifecycleSnapshot):Promise<void>;
  stopAndFenceWriters(snapshot:LifecycleSnapshot):Promise<void>;
  assertFenced(snapshot:LifecycleSnapshot):Promise<void>;
  holdIntakeClosed(snapshot:LifecycleSnapshot):Promise<void>;
  restoreWriters(snapshot:LifecycleSnapshot):Promise<void>;
  verifyRestored(snapshot:LifecycleSnapshot):Promise<void>;
  restoreIntake(snapshot:LifecycleSnapshot):Promise<void>;
}
/** Management connection is outside all source databases. An exclusive lock
 * survives all orchestration operations and fences competing coordinators. */
export interface DatabaseAdmissionFence {
  withExclusive<T>(work:()=>Promise<T>):Promise<T>;
  prepare():Promise<DatabaseAdmissionState[]>;
  closeAdmissions(original:DatabaseAdmissionState[]):Promise<void>;
  assertClosed(original:DatabaseAdmissionState[]):Promise<void>;
  restoreAdmissions(original:DatabaseAdmissionState[]):Promise<void>;
}

const safeIdentity=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const safeDatabase=/^[a-z][a-z0-9_]{0,62}$/;
const writerKinds=new Set<WriterKind>(['intake','application','memory','temporal']);
function validPlan(plan:DowntimePlan){
  if(typeof plan.installationId!=='string'||!safeIdentity.test(plan.installationId)||plan.sourceDatabases.length!==3||
    new Set(plan.sourceDatabases).size!==3||plan.sourceDatabases.some(name=>typeof name!=='string'||!safeDatabase.test(name)))throw new Error('Invalid installation plan.');
  if(plan.writers.length<4||plan.writers.length>200||new Set(plan.writers.map(w=>w.id)).size!==plan.writers.length
    ||plan.writers.some(w=>typeof w.id!=='string'||!safeIdentity.test(w.id)||!writerKinds.has(w.kind))
    ||[...writerKinds].some(kind=>!plan.writers.some(w=>w.kind===kind)))throw new Error('Incomplete registered writer inventory.');
}
function validateSnapshot(plan:DowntimePlan,snapshot:LifecycleSnapshot){
  if(snapshot.installationId!==plan.installationId)throw new Error('Downtime installation identity mismatch.');
  if(typeof snapshot.intakeOpen!=='boolean'||snapshot.writers.length!==plan.writers.length
    ||snapshot.writers.some(w=>typeof w.running!=='boolean'||!plan.writers.some(expected=>w.id===expected.id&&w.kind===expected.kind))
    ||new Set(snapshot.writers.map(w=>w.id)).size!==snapshot.writers.length)throw new Error('Writer inventory mismatch.');
}
function validateDatabases(plan:DowntimePlan,databases:DatabaseAdmissionState[]){
  if(databases.length!==3||new Set(databases.map(d=>d.name)).size!==3
    ||new Set(databases.map(d=>d.clusterIdentifier)).size!==1
    ||databases.some(d=>!plan.sourceDatabases.includes(d.name)||d.allowConnections!==true||!Number.isSafeInteger(d.oid)||d.oid<=0
      ||typeof d.clusterIdentifier!=='string'||!/^\d{1,20}$/.test(d.clusterIdentifier)))
    throw new Error('Source database identity or admission baseline mismatch.');
}
function insideWindow(plan:DowntimePlan,window:ApprovedDowntimeWindow,now:Date){
  const start=Date.parse(window?.startsAt??''),end=Date.parse(window?.endsAt??'');
  if(window?.installationId!==plan.installationId||typeof window.windowId!=='string'||!safeIdentity.test(window.windowId)||typeof window.startsAt!=='string'||typeof window.endsAt!=='string'
    ||!Number.isFinite(start)||!Number.isFinite(end)||end<=start||end-start>2*60*60*1000)
    throw new Error('Invalid approved downtime window.');
  return now.getTime()>=start&&now.getTime()<end;
}
function validateIntent(plan:DowntimePlan,intent:DowntimeIntent){
  if(intent.version!==1||intent.installationId!==plan.installationId||typeof intent.windowId!=='string'||!safeIdentity.test(intent.windowId)||!/^[a-f0-9]{32}$/.test(intent.operationId))throw new Error('Recovery installation or intent mismatch.');
  validateSnapshot(plan,intent.snapshot);validateDatabases(plan,intent.databases);
}

/**
 * Private immutable local intent. The caller holds the installation-wide
 * management lock for all read/create/clear operations. It is written and
 * fsynced before the first mutation, and removed only once every original
 * state has been independently verified restored. A crash before create
 * completes never permits mutation; a malformed journal fails closed.
 */
export class FileDowntimeJournal implements DowntimeJournal {
  constructor(private readonly file:string){}
  private async syncParent(){
    const dir=await open(path.dirname(this.file),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    try{await dir.sync();}finally{await dir.close();}
  }
  async read():Promise<DowntimeIntent|undefined>{
    let handle;
    try{handle=await open(this.file,constants.O_RDONLY|constants.O_NOFOLLOW);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
    try{
      const info=await handle.stat();
      if(!info.isFile()||(info.mode&0o077)!==0||info.size<=0||info.size>128*1024)throw new Error('Invalid private downtime journal.');
      const data=JSON.parse(await handle.readFile('utf8')) as DowntimeIntent;
      if(!data||typeof data!=='object'||data.version!==1||!/^[a-f0-9]{32}$/.test(data.operationId))throw new Error('Invalid downtime intent.');
      return data;
    }finally{await handle.close();}
  }
  async create(intent:DowntimeIntent){
    const payload=JSON.stringify(intent);
    if(Buffer.byteLength(payload)>128*1024)throw new Error('Downtime intent exceeds limit.');
    const handle=await open(this.file,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    try{await handle.writeFile(payload);await handle.sync();}finally{await handle.close();}
    await this.syncParent();
  }
  async clear(operationId:string){
    const existing=await this.read();
    if(!existing||existing.operationId!==operationId)throw new Error('Downtime journal operation identity mismatch.');
    await unlink(this.file);
    await this.syncParent();
  }
}

interface ManagementOptions{
  plan:DowntimePlan; lifecycle:DowntimeLifecycle; admission:DatabaseAdmissionFence; journal:DowntimeJournal;
}
async function restoreOriginal(options:ManagementOptions,intent:DowntimeIntent){
  validateIntent(options.plan,intent);
  // Management-plane hold is independent of the DB it must reopen. Never
  // release intake until every original writer state and readiness verifies.
  try{
    await options.lifecycle.holdIntakeClosed(intent.snapshot);
    await options.admission.restoreAdmissions(intent.databases);
    await options.lifecycle.restoreWriters(intent.snapshot);
    await options.lifecycle.verifyRestored(intent.snapshot);
    await options.lifecycle.restoreIntake(intent.snapshot);
    await options.journal.clear(intent.operationId);
  }catch(error){
    // If reopening intake or journal cleanup lost its ACK, conservatively
    // hold intake again; recovery must verify the original installation.
    await options.lifecycle.holdIntakeClosed(intent.snapshot).catch(()=>undefined);
    throw error;
  }
}
export async function recoverPlannedDowntimeCheckpoint(options:ManagementOptions){
  validPlan(options.plan);
  return options.admission.withExclusive(async()=>{
    const intent=await options.journal.read();
    if(!intent)return {status:'no-recovery' as const};
    validateIntent(options.plan,intent);
    for(const item of intent.snapshot.writers)Object.freeze(item);Object.freeze(intent.snapshot.writers);Object.freeze(intent.snapshot);
    for(const item of intent.databases)Object.freeze(item);Object.freeze(intent.databases);Object.freeze(intent);
    await restoreOriginal(options,intent);
    return {status:'recovered' as const};
  });
}

/** Run from the external scheduler in its operator-approved maintenance window.
 * Capture must call assertHeld immediately before authenticated publication
 * (the existing captureCoherentCheckpoint does so). No production service
 * management or storage/network credentials are provisioned here. */
export async function runPlannedDowntimeCheckpoint<T>(options:ManagementOptions&{
  window:ApprovedDowntimeWindow; readLatest:()=>Promise<{capturedAt:string}|undefined>; now?:()=>Date;
  capture:(assertHeld:()=>Promise<void>)=>Promise<T>;
}){
  validPlan(options.plan);
  const now=options.now??(()=>new Date());
  try{return await options.admission.withExclusive(async()=>{
    // A stale intent must be recovered even if a prior pair is still fresh.
    // Never silently skip over an intentionally held installation.
    if(await options.journal.read())return {status:'recovery-required' as const};
    if(!coherentCheckpointDue(await options.readLatest(),now()))return {status:'not-due' as const};
    // The outside scheduler must present a configured, installation-specific
    // window. No mutation is permitted on an arbitrary due signal alone.
    if(!insideWindow(options.plan,options.window,now()))return {status:'outside-window' as const};
    const snapshot=structuredClone(await options.lifecycle.snapshot());
    validateSnapshot(options.plan,snapshot);
    for(const item of snapshot.writers)Object.freeze(item);Object.freeze(snapshot.writers);Object.freeze(snapshot);
    const databases=structuredClone(await options.admission.prepare());
    validateDatabases(options.plan,databases);
    for(const item of databases)Object.freeze(item);Object.freeze(databases);
    const intent:DowntimeIntent={version:1,operationId:randomUUID().replaceAll('-',''),installationId:options.plan.installationId,windowId:options.window.windowId,snapshot,databases};
    // Persistent write-ahead intent: no service or admission mutation before it.
    await options.journal.create(intent);
    let result:T|undefined;
    let captureFailed=false;
    try{
      if(!insideWindow(options.plan,options.window,now()))throw new Error('Downtime window expired before drain.');
      await options.lifecycle.closeIntakeAndDrain(snapshot);
      if(!insideWindow(options.plan,options.window,now()))throw new Error('Downtime window expired after drain.');
      await options.lifecycle.stopAndFenceWriters(snapshot);
      await options.lifecycle.assertFenced(snapshot);
      if(!insideWindow(options.plan,options.window,now()))throw new Error('Downtime window expired before database fence.');
      await options.admission.closeAdmissions(databases);
      const assertHeld=async()=>{
        if(!insideWindow(options.plan,options.window,now()))throw new Error('Downtime window expired before capture publication.');
        await options.lifecycle.assertFenced(snapshot);
        await options.admission.assertClosed(databases);
        await options.lifecycle.assertFenced(snapshot);
      };
      await assertHeld();
      result=await options.capture(assertHeld);
    }catch{captureFailed=true;}
    try{await restoreOriginal(options,intent);}
    catch{throw new Error('Planned downtime recovery required. Verify the durable intent and original state; do not reopen intake manually.');}
    if(captureFailed)throw new Error('Paired checkpoint capture failed; original installation state restored.');
    return {status:'captured' as const,checkpoint:result as T};
  });}catch(error){if(error instanceof CheckpointCoordinatorBusy)return {status:'busy' as const};throw error;}
}


/** Complete paired-backup entry point for the independently installed
 * management adapter. Due check, fenced capture/publication, failure marker
 * and ordered release share the same supervisor/journal. Existing online
 * maintenance workflows never invoke this service-lifecycle operation. */
export async function runPlannedCoherentBackup(options:ManagementOptions&{
  window:ApprovedDowntimeWindow;now?:()=>Date;backupRoot:string;key:Buffer;
  appPool:Pool;statePool:Pool;visibilityPool:Pool;
  appDatabase:string;stateDatabase:string;visibilityDatabase:string;
  memoryRepositories:MemoryRepositorySource[];
}){
  const sources=[options.appDatabase,options.stateDatabase,options.visibilityDatabase];
  if(new Set(sources).size!==3||sources.some(name=>!options.plan.sourceDatabases.includes(name)))throw new Error('Paired checkpoint database plan mismatch.');
  const now=options.now??(()=>new Date());
  const checkpointId='paired-'+randomUUID().replaceAll('-','');
  try{
    return await runPlannedDowntimeCheckpoint({...options,now,
      readLatest:()=>latestCoherentCheckpoint(options.backupRoot,options.key,now()),
      capture:assertFence=>captureCoherentCheckpoint({root:path.join(options.backupRoot,checkpointId),checkpointId,
        key:options.key,appPool:options.appPool,statePool:options.statePool,visibilityPool:options.visibilityPool,
        appDatabase:options.appDatabase,stateDatabase:options.stateDatabase,visibilityDatabase:options.visibilityDatabase,
        memoryRepositories:options.memoryRepositories,assertFence})});
  }catch(error){
    await recordCoherentCheckpointFailure(options.backupRoot,checkpointId,options.key,now()).catch(()=>undefined);
    throw error;
  }
}
