import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { Pool } from 'pg';
import { parseBackupKey } from './backup-artifact';
import { captureCoherentCheckpoint, coherentCheckpointDue, latestCoherentCheckpoint, recordCoherentCheckpointFailure, restoreCoherentCheckpoint } from './coherent-checkpoint';
import type { MemoryRepositorySource } from './maintenance';

function poolFromEnv(variable:string,expected:string){
  const url=process.env[variable];
  if(!url||decodeURIComponent(new URL(url).pathname.slice(1))!==expected)throw new Error('Checkpoint connection identity mismatch.');
  return new Pool({connectionString:url,max:1});
}
function memoryRepositories():MemoryRepositorySource[]{
  const raw=process.env.MAINTENANCE_MEMORY_REPOSITORIES;
  const parsed:unknown=raw?JSON.parse(raw):[];
  if(!Array.isArray(parsed)||parsed.some(item=>!item||typeof item.name!=='string'||typeof item.path!=='string'))throw new Error('Invalid memory repository configuration.');
  return parsed as MemoryRepositorySource[];
}
async function main(){
  const [mode,root,appName,stateName,visibilityName,confirmation,output]=process.argv.slice(2);
  if(!mode||!root||!['due','capture-if-due','restore'].includes(mode))throw new Error('Explicit checkpoint action required.');
  const key=parseBackupKey(process.env.MAINTENANCE_BACKUP_KEY);
  if(mode==='due'){
    const latest=await latestCoherentCheckpoint(root,key);
    console.log(JSON.stringify({due:coherentCheckpointDue(latest,new Date()),latest}));
    return;
  }
  if(!appName||!stateName||!visibilityName||new Set([appName,stateName,visibilityName]).size!==3
    ||confirmation!==`--confirm-${mode==='restore'?'isolated':'externally-fenced'}:${appName},${stateName},${visibilityName}`)throw new Error('Explicit confirmation of distinct sources or isolated targets required.');
  const appPool=poolFromEnv(mode==='restore'?'MAINTENANCE_RESTORE_DATABASE_URL':'MAINTENANCE_CHECKPOINT_APPLICATION_DATABASE_URL',appName);
  let statePool:Pool|undefined,visibilityPool:Pool|undefined;
  try{
    statePool=poolFromEnv('MAINTENANCE_TEMPORAL_STATE_DATABASE_URL',stateName);
    visibilityPool=poolFromEnv('MAINTENANCE_TEMPORAL_VISIBILITY_DATABASE_URL',visibilityName);
    if(mode==='restore'){
      if(!output)throw new Error('New isolated output directory required.');
      console.log(JSON.stringify(await restoreCoherentCheckpoint({root,checkpointId:path.basename(root),key,outputDirectory:output,
        appPool,statePool,visibilityPool,appTarget:appName,stateTarget:stateName,visibilityTarget:visibilityName})));
    }else{
      // CLI is called by an independently approved external scheduler *inside*
      // an all-writer fence. It does not acquire a production fence, stop/start
      // services, or assert that a confirmation flag itself enforces isolation.
      const latest=await latestCoherentCheckpoint(root,key);
      if(!coherentCheckpointDue(latest,new Date())){console.log(JSON.stringify({status:'not-due'}));return;}
      await mkdir(root,{recursive:true,mode:0o700});
      const checkpointId='paired-'+randomUUID().replaceAll('-','');
      try {
      const result=await captureCoherentCheckpoint({root:path.join(root,checkpointId),checkpointId,key,appPool,statePool,visibilityPool,
        appDatabase:appName,stateDatabase:stateName,visibilityDatabase:visibilityName,memoryRepositories:memoryRepositories(),assertFence:async()=>{
          // The independent runner must hold its own fence throughout this
          // process. captureCoherentCheckpoint separately checks each DB for
          // other client connections before/after each stream.
        }});
      console.log(JSON.stringify({status:'captured',...result}));
      } catch (error) {
        await recordCoherentCheckpointFailure(root,checkpointId,key).catch(()=>undefined);
        throw error;
      }
    }
  }finally{await Promise.all([appPool.end(),statePool?.end(),visibilityPool?.end()]);}
}
main().catch(()=>{console.error('Paired checkpoint operation failed. Do not start services from incomplete isolated targets.');process.exitCode=1;});
