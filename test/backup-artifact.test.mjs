import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { writeEncryptedArtifact, readEncryptedArtifact, readArtifactJsonl, parseBackupKey, evaluateOffsiteAllowance } from '../dist/backup-artifact.js';

const key = Buffer.alloc(32, 91);
async function withDirectory(work) {
  const directory = await mkdtemp(join(tmpdir(), 'erwin-backup-test-'));
  try { await work(directory); } finally { await rm(directory,{recursive:true,force:true}); }
}
async function collect(source) {
  const chunks = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks);
}
test('large streamed JSONL is compressed and encrypted with no plaintext files or sensitive metadata leaked', async () => withDirectory(async (d) => {
  const file = join(d, 'data');
  const expected = createHash('sha256');
  let count = 0;
  async function* rows() {
    for (let i=0;i<12000;i++) {
      const line=JSON.stringify({i, message:'not-a-secret-fixture'.repeat(120), unicode:'a\u2028b'})+'\n';
      count++;
      expected.update(line);
      yield line;
    }
  }
  const metadata=await writeEncryptedArtifact(file, rows(), key, 'backup-fixture/postgres/fixture');
  assert.equal(count,12000);
  assert.equal(metadata.sha256,expected.digest('hex'));
  assert.ok(metadata.encryptedBytes < metadata.plaintextBytes / 20);
  assert.equal((await readFile(file)).includes('not-a-secret-fixture'),false);
  assert.deepEqual(await readdir(d),['data']);
  let restored=0;
  for await (const line of readArtifactJsonl(readEncryptedArtifact(file,key,'backup-fixture/postgres/fixture'))) {
    assert.equal(JSON.parse(line).i,restored++);
  }
  assert.equal(restored,12000);
}));
test('wrong key, swapped artifact identity, truncation and ciphertext tampering are rejected', async () => withDirectory(async d=>{
  const file=join(d,'data');
  await writeEncryptedArtifact(file,['a confidential fixture'],key,'id-a');
  const bytes=await readFile(file);
  await assert.rejects(()=>collect(readEncryptedArtifact(file,Buffer.alloc(32,12),'id-a')));
  await assert.rejects(()=>collect(readEncryptedArtifact(file,key,'id-b')));
  await writeFile(file,bytes.subarray(0,bytes.length-1));
  await assert.rejects(()=>collect(readEncryptedArtifact(file,key,'id-a')));
  bytes[25]^=1;
  await writeFile(file,bytes);
  await assert.rejects(()=>collect(readEncryptedArtifact(file,key,'id-a')));
}));
test('interrupted source leaves no incomplete file or temp artefact', async()=>withDirectory(async d=>{
  async function* failing(){yield 'sensitive';throw new Error('source failed');}
  await assert.rejects(()=>writeEncryptedArtifact(join(d,'data'),failing(),key,'id'));
  assert.deepEqual(await readdir(d),[]);
}));
test('key is explicit and strict; free offsite is fail closed unless all allowances proven',()=>{
  assert.throws(()=>parseBackupKey(undefined));
  assert.throws(()=>parseBackupKey('invalid'));
  assert.deepEqual(parseBackupKey(key.toString('base64')),key);
  const size=1000;
  assert.equal(evaluateOffsiteAllowance(size,undefined).eligible,false);
  const allowance={verifiedAtMs:100,storageBytes:50000,remainingUploadRequests:1000,remainingDownloadBytes:50000,remainingDownloadRequests:1000,zeroCost:true};
  assert.equal(evaluateOffsiteAllowance(size,allowance,100).eligible,true);
  assert.equal(evaluateOffsiteAllowance(size,{...allowance,storageBytes:47000},100).eligible,false);
  assert.equal(evaluateOffsiteAllowance(size,{...allowance,zeroCost:false},100).eligible,false);
  assert.equal(evaluateOffsiteAllowance(size,allowance,100+86400001).eligible,false);
});

test('synthetic offsite adapter is never called without verified allowance and preserves local success on failure', async ()=>{
  const {copyBackupOffsiteIfFree}=await import('../dist/backup-artifact.js');
  let uploads=0;
  const receipt={verifiedAtMs:100,storageBytes:100000,remainingUploadRequests:10000,remainingDownloadBytes:100000,remainingDownloadRequests:10000,zeroCost:true};
  const input={directory:'/synthetic',backupId:'synthetic',encryptedBytes:1000,artifacts:4,now:100};
  assert.equal((await copyBackupOffsiteIfFree(input)).status,'not-configured');
  assert.equal((await copyBackupOffsiteIfFree({...input,adapter:{verifiedAllowance:async()=>({...receipt,storageBytes:1}),
    uploadEncryptedBackup:async()=>{uploads++;}}})).status,'skipped-unverified');
  assert.equal(uploads,0);
  assert.equal((await copyBackupOffsiteIfFree({...input,adapter:{verifiedAllowance:async()=>receipt,
    uploadEncryptedBackup:async request=>{uploads++;assert.equal(request.maxRequests,16);throw new Error('synthetic secret');}}})).status,'failed');
  assert.equal(uploads,1);
  assert.equal((await copyBackupOffsiteIfFree({...input,adapter:{verifiedAllowance:async()=>receipt,uploadEncryptedBackup:async()=>{uploads++;}}})).status,'succeeded');
  assert.equal(uploads,2);
});
test('backup health boundary is inclusive and no success is stale', async ()=>{
  const {backupHealthEvent,maxBackupAgeMs}=await import('../dist/maintenance-alerts.js');
  const now=new Date('2026-12-31T00:00:00Z');
  assert.equal(backupHealthEvent(undefined,now),'backup-stale:never');
  assert.equal(backupHealthEvent({backup_id:'a',completed_at:new Date(now.getTime()-maxBackupAgeMs+1)},now),undefined);
  assert.equal(backupHealthEvent({backup_id:'a',completed_at:new Date(now.getTime()-maxBackupAgeMs)},now),'backup-stale:a');
});

test('global maintenance dashboard denies Project admins, operators, stale sessions and missing CSRF',async t=>{
  const Fastify=(await import('fastify')).default;
  const {createInMemoryAuthStore}=await import('../dist/auth-store.js');
  const {registerAuthGuard}=await import('../dist/auth-middleware.js');
  const {registerDashboardMaintenanceApi}=await import('../dist/dashboard-maintenance-api.js');
  let now=Date.now();
  const store=createInMemoryAuthStore(()=>new Date(now));
  const admin=await store.createUser({email:'global-backup-admin@example.test',displayName:'Admin',globalRole:'admin'});
  const operator=await store.createUser({email:'global-backup-operator@example.test',displayName:'Operator',globalRole:'operator'});
  const scoped=await store.createUser({email:'project-backup-admin@example.test',displayName:'Project admin',projectRoles:{ALPHA:'admin'}});
  const [adminSession,operatorSession,scopedSession]=await Promise.all([admin,operator,scoped].map(user=>store.createSession({userId:user.userId,provider:'github'})));
  const app=Fastify();
  t.after(()=>app.close());
  await registerAuthGuard(app,{store,now:()=>new Date(now)});
  const starts=[];
  await registerDashboardMaintenanceApi(app,{query:async()=>({rows:[]})},{workflow:{start:async(...args)=>starts.push(args)}});
  const headers=(session,csrf=true)=>({origin:'http://127.0.0.1:3000',cookie:'erwin_session='+session.rawToken,...(csrf?{'x-csrf-token':session.session.csrfToken}:{})});
  assert.equal((await app.inject({url:'/api/dashboard/maintenance'})).statusCode,401);
  for(const session of [operatorSession,scopedSession]){
    assert.equal((await app.inject({url:'/api/dashboard/maintenance?project=ALPHA',headers:headers(session)})).statusCode,403);
    assert.equal((await app.inject({method:'POST',url:'/api/dashboard/maintenance/backups',headers:headers(session)})).statusCode,403);
  }
  assert.equal((await app.inject({url:'/api/dashboard/maintenance',headers:headers(adminSession)})).statusCode,200);
  assert.equal((await app.inject({method:'POST',url:'/api/dashboard/maintenance/backups',headers:headers(adminSession,false)})).statusCode,403);
  const missingOrigin=headers(adminSession); delete missingOrigin.origin;
  assert.equal((await app.inject({method:'POST',url:'/api/dashboard/maintenance/backups',headers:missingOrigin})).statusCode,403);
  assert.equal((await app.inject({method:'POST',url:'/api/dashboard/maintenance/backups',headers:headers(adminSession)})).statusCode,202);
  assert.equal(starts.length,1);
  assert.equal(starts[0][0],'maintenanceBackupWorkflow');
  now+=20*60*1000;
  assert.equal((await app.inject({method:'POST',url:'/api/dashboard/maintenance/backups',headers:headers(adminSession)})).statusCode,403);
  assert.equal(starts.length,1);
});
test('production refuses missing, malformed and development backup keys',async()=>{
  const {backupKeyFromEnv}=await import('../dist/backup-artifact.js');
  const mode={ERWIN_DEPLOYMENT_MODE:' Production '};
  assert.throws(()=>backupKeyFromEnv(mode));
  assert.throws(()=>backupKeyFromEnv({...mode,MAINTENANCE_BACKUP_KEY:Buffer.alloc(32,91).toString('base64')}));
  assert.equal(backupKeyFromEnv({...mode,MAINTENANCE_BACKUP_KEY:Buffer.alloc(32,2).toString('base64')}).length,32);
});

test('memory repositories preserve empty directories and encrypted file bytes, rejecting symbolic links',async()=>withDirectory(async d=>{
  const {mkdir,symlink}=await import('node:fs/promises');
  const {exportEncryptedMemory}=await import('../dist/maintenance-streaming.js');
  const root=join(d,'source');
  await mkdir(join(root,'empty'),{recursive:true});
  await writeFile(join(root,'record'),'synthetic memory bytes');
  const result=await exportEncryptedMemory([{name:'fixture',path:root}],join(d,'backup'),'backup-fixture',key);
  assert.deepEqual(result.repositories,['fixture']);
  assert.deepEqual(result.directories,[{repository:'fixture',relative:'empty'}]);
  assert.equal(result.files.length,1);
  assert.equal((await collect(readEncryptedArtifact(join(d,'backup',result.files[0].file),key,'backup-fixture/'+result.files[0].file))).toString(),'synthetic memory bytes');
  await symlink(join(root,'record'),join(root,'link'));
  await assert.rejects(()=>exportEncryptedMemory([{name:'fixture',path:root}],join(d,'backup2'),'backup-fixture2',key));
}));

test('loopback S3-transfer fixture receives ciphertext only after allowance passes; rejected copy retains local artifact',async t=>withDirectory(async d=>{
  const {createServer}=await import('node:http');
  const {copyBackupOffsiteIfFree}=await import('../dist/backup-artifact.js');
  const file=join(d,'encrypted');
  await writeEncryptedArtifact(file,['synthetic backup secret'],key,'synthetic/s3');
  let received=0;
  const server=createServer(async(req,res)=>{
    const data=await collect(req);
    received++;
    assert.equal(req.method,'PUT');
    assert.equal(data.subarray(0,8).toString(),'ERWINB02');
    assert.equal(data.includes('synthetic backup secret'),false);
    res.writeHead(503).end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  try {
    const encrypted=await readFile(file);
    const receipt={verifiedAtMs:100,storageBytes:1_000_000,remainingUploadRequests:1000,remainingDownloadBytes:1_000_000,remainingDownloadRequests:1000,zeroCost:true};
    const adapter={verifiedAllowance:async()=>receipt,uploadEncryptedBackup:async()=>{
      const response=await fetch('http://127.0.0.1:'+server.address().port+'/fixture/backup',{method:'PUT',body:encrypted});
      if(!response.ok)throw new Error('synthetic delivery failed');
    }};
    const base={adapter,directory:d,backupId:'synthetic',encryptedBytes:encrypted.length,artifacts:1,now:100};
    assert.equal((await copyBackupOffsiteIfFree({...base,adapter:{...adapter,verifiedAllowance:async()=>undefined}})).status,'skipped-unverified');
    assert.equal(received,0);
    assert.equal((await copyBackupOffsiteIfFree(base)).status,'failed');
    assert.equal(received,1);
    assert.deepEqual(await readFile(file),encrypted);
  }finally{server.close();}
}));

test('online archive fetches bounded running history from authoritative execution description when visibility reports zero',async()=>withDirectory(async d=>{
  const {exportEncryptedTemporal}=await import('../dist/maintenance-streaming.js');
  const listed={workflowId:'wf-fixture',runId:'run-fixture',type:'synthetic',taskQueue:'fixture',status:{name:'RUNNING'},historyLength:0,startTime:new Date()};
  const token=Uint8Array.from([1]);
  let requests=0;
  const client={options:{namespace:'fixture'},workflow:{
    list:async function*(){yield listed;},
    getHandle:(workflowId,runId)=>({describe:async()=>{
      assert.equal(workflowId,listed.workflowId);assert.equal(runId,listed.runId);
      return {...listed,historyLength:3};
    }})
  },workflowService:{getWorkflowExecutionHistory:async request=>{
    requests++;
    assert.equal(request.execution.runId,listed.runId);
    assert.equal(request.waitNewEvent,false);
    if(requests===1){assert.equal(request.nextPageToken,undefined);return {history:{events:[{eventId:1},{eventId:2}]},nextPageToken:token};}
    assert.deepEqual(request.nextPageToken,token);
    // One event was added after the authoritative length snapshot. It must not
    // extend the bounded point-in-time prefix.
    return {history:{events:[{eventId:3},{eventId:4}]},nextPageToken:Uint8Array.from([2])};
  }}};
  const result=await exportEncryptedTemporal(client,d,'backup-fixture',key);
  assert.equal(requests,2);
  assert.equal(result.eventCount,3);
  const records=[];
  for await(const line of readArtifactJsonl(readEncryptedArtifact(join(d,result.file),key,'backup-fixture/'+result.file)))records.push(JSON.parse(line));
  assert.equal(records[0].historyLength,3);
  assert.deepEqual(records.slice(1).map(record=>record.event.eventId),[1,2,3]);
}));

test('online archive fails closed on unknown paged history or a gapped authoritative prefix',async()=>withDirectory(async d=>{
  const {exportEncryptedTemporal}=await import('../dist/maintenance-streaming.js');
  const listed={workflowId:'wf-fixture',runId:'run-fixture',type:'synthetic',taskQueue:'fixture',status:{name:'RUNNING'},historyLength:0,startTime:new Date()};
  const makeClient=(length,events,nextPageToken)=>({options:{namespace:'fixture'},workflow:{
    list:async function*(){yield listed;},getHandle:()=>({describe:async()=>({...listed,historyLength:length})})
  },workflowService:{getWorkflowExecutionHistory:async()=>({history:{events},nextPageToken})}});
  await assert.rejects(()=>exportEncryptedTemporal(makeClient(0,[{eventId:1}],Uint8Array.from([1])),d,'backup-fixture',key),/prefix unavailable/);
  await assert.rejects(()=>exportEncryptedTemporal(makeClient(2,[{eventId:1},{eventId:3}]),d,'backup-fixture',key),/not contiguous/);
  const result=await exportEncryptedTemporal(makeClient(0,[{eventId:1}]),d,'backup-fixture',key);
  assert.equal(result.eventCount,1);
}));
