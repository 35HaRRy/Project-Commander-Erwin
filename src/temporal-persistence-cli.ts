import { Pool } from 'pg';
import { parseBackupKey } from './backup-artifact';
import { captureQuiescedTemporalPersistence, restoreQuiescedTemporalPersistence } from './temporal-persistence-checkpoint';
async function main() {
  const [mode,root,checkpointId,stateName,visibilityName,confirmation] = process.argv.slice(2);
  if (!root||!checkpointId||!stateName||!visibilityName||stateName===visibilityName
    || !['capture','restore'].includes(mode??'')
    || confirmation!==`--confirm-${mode}:${stateName},${visibilityName}`) throw new Error('Explicit persistence confirmation required.');
  const stateUrl=process.env.MAINTENANCE_TEMPORAL_STATE_DATABASE_URL;
  const visibilityUrl=process.env.MAINTENANCE_TEMPORAL_VISIBILITY_DATABASE_URL;
  if (!stateUrl||!visibilityUrl||decodeURIComponent(new URL(stateUrl).pathname.slice(1))!==stateName
    ||decodeURIComponent(new URL(visibilityUrl).pathname.slice(1))!==visibilityName) throw new Error('Persistence connection identity mismatch.');
  const key=parseBackupKey(process.env.MAINTENANCE_BACKUP_KEY);
  const statePool=new Pool({connectionString:stateUrl,max:1});
  const visibilityPool=new Pool({connectionString:visibilityUrl,max:1});
  try {
    const result=mode==='capture'
      ? await captureQuiescedTemporalPersistence({root,checkpointId,statePool,visibilityPool,stateDatabase:stateName,visibilityDatabase:visibilityName,key,confirmedQuiesced:true})
      : await restoreQuiescedTemporalPersistence({root,checkpointId,statePool,visibilityPool,stateTarget:stateName,visibilityTarget:visibilityName,key});
    console.log(JSON.stringify(result));
  } finally { await Promise.all([statePool.end(),visibilityPool.end()]); }
}
main().catch(()=>{
  console.error('Persistence checkpoint operation failed. Do not start Temporal from incomplete isolated targets.');
  process.exitCode=1;
});
