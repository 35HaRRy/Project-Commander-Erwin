import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Pool } from 'pg';
import { parseBackupKey, readEncryptedArtifact } from './backup-artifact';
import { readEncryptedManifest, restorePostgresIntoEmptyTarget } from './maintenance-streaming';

async function main() {
  const [backupDirectoryArg, backupId, targetDatabase, outputDirectoryArg, confirmation] = process.argv.slice(2);
  if (!backupDirectoryArg || !backupId || !/^backup-[a-f0-9]{32}-attempt-[0-9]+$/.test(backupId)
    || !targetDatabase || !/^erwin_restore_[a-z0-9_]{1,40}$/.test(targetDatabase) || !outputDirectoryArg
    || confirmation !== '--confirm-isolated:' + targetDatabase) throw new Error('Explicit isolated target confirmation required.');
  const key = parseBackupKey(process.env.MAINTENANCE_BACKUP_KEY);
  const connectionString = process.env.MAINTENANCE_RESTORE_DATABASE_URL;
  if (!connectionString || decodeURIComponent(new URL(connectionString).pathname.slice(1)) !== targetDatabase) {
    throw new Error('Recovery connection must name the confirmed isolated database.');
  }
  const backupDirectory = await realpath(backupDirectoryArg);
  if (path.basename(backupDirectory) !== backupId) throw new Error('Backup directory identity mismatch.');
  const outputParent = await realpath(path.dirname(outputDirectoryArg));
  const outputDirectory = path.join(outputParent, path.basename(outputDirectoryArg));
  if (outputDirectory === backupDirectory || outputDirectory.startsWith(backupDirectory + path.sep)
    || backupDirectory.startsWith(outputDirectory + path.sep)) throw new Error('Recovery destination overlaps protected artifacts.');
  const manifest = await readEncryptedManifest(backupDirectory,backupId,key);
  // Only create a new isolated output directory; never overwrite an existing
  // memory repository or recover Temporal history as active execution state.
  await mkdir(outputDirectory,{mode:0o700});
  let completed = false;
  const pool = new Pool({ connectionString, max:1 });
  const started = Date.now();
  try {
    const safe = (repository:string,relative?:string) => {
      if(!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(repository)
        || (relative!==undefined&&(relative.includes('\\')||relative.split('/').some(part=>!part||part==='.'||part==='..')))) throw new Error('Invalid memory recovery path.');
      return path.join(outputDirectory,'memory',repository,...(relative?.split('/')??[]));
    };
    for (const repository of manifest.memory.repositories) await mkdir(safe(repository),{recursive:true,mode:0o700});
    for (const directory of manifest.memory.directories) await mkdir(safe(directory.repository,directory.relative),{recursive:true,mode:0o700});
    for (const [index,file] of manifest.memory.files.entries()) {
      if (file.file !== `memory/${index}.gz.enc` || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(file.repository)
        || file.relative.includes('\\') || file.relative.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Invalid memory recovery path.');
      const destination = safe(file.repository,file.relative);
      await mkdir(path.dirname(destination),{recursive:true,mode:0o700});
      const hash = createHash('sha256');
      let bytes = 0;
      const meter = new Transform({ transform(chunk: Buffer, _encoding, callback) { hash.update(chunk); bytes+=chunk.length; if(bytes>file.plaintextBytes)callback(new Error('Memory restoration length exceeded')); else callback(null,chunk); } });
      await pipeline(Readable.from(readEncryptedArtifact(path.join(backupDirectory,file.file),key,backupId+'/'+file.file)),
        meter,createWriteStream(destination,{flags:'wx',mode:0o600}));
      if (hash.digest('hex') !== file.sha256 || bytes !== file.plaintextBytes) throw new Error('Memory restore mismatch.');
    }
    const history = manifest.temporal;
    if (history.file !== 'temporal/history.jsonl.gz.enc') throw new Error('Invalid Temporal history path.');
    const hash = createHash('sha256');
    let bytes = 0;
    await pipeline(Readable.from(readEncryptedArtifact(path.join(backupDirectory,history.file),key,backupId+'/'+history.file)),
      new Transform({transform(chunk:Buffer,_encoding,callback){hash.update(chunk);bytes+=chunk.length;if(bytes>history.plaintextBytes)callback(new Error('History restoration length exceeded'));else callback(null,chunk);}}),
      createWriteStream(path.join(outputDirectory,'temporal-history.jsonl'),{flags:'wx',mode:0o600}));
    if (hash.digest('hex') !== history.sha256 || bytes !== history.plaintextBytes) throw new Error('Temporal archive integrity mismatch.');
    const restored = await restorePostgresIntoEmptyTarget(pool,targetDatabase,backupDirectory,manifest,key);
    completed = true;
    console.log(JSON.stringify({ ...restored, verifiedAt:new Date().toISOString(),durationMs:Date.now()-started,
      memoryFiles:manifest.memory.files.length, temporalHistoryArchiveOnly:true, liveTemporalRecovery:false }));
  } finally {
    await pool.end();
    if (!completed) await rm(outputDirectory,{recursive:true,force:true});
  }
}
main().catch(() => {
  console.error('Isolated recovery aborted. Verify target preparation, key, artifact integrity and schema; no live recovery was performed.');
  process.exitCode=1;
});
