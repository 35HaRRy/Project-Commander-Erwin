import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

test('private backup pull/ack accepts only scoped global maintenance service and emits static redacted text',async t=>{
  const {registerBackupAlertDeliveryApi}=await import('../dist/backup-alert-delivery-api.js');
  const app=Fastify();
  t.after(()=>app.close());
  const service = (role='admin', scopes=['maintenance:write'],projectKeys=null)=>({kind:'service',tokenId:'fixture',name:'fixture',actor:'service:fixture',role,scopes,projectKeys});
  const principals={global:service(),scoped:service('admin',['maintenance:write'],['ALPHA']),reader:service('admin',['maintenance:read']),operator:service('operator'),
    browser:{kind:'user',actor:'user:fixture',globalRole:'admin',projectRoles:{}}};
  app.addHook('onRequest',async req=>{req.auth=principals[req.headers.authorization];});
  const notificationId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',claimToken='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const payload={type:'checkpoint-stale',internalPath:'/not-for-delivery',secret:'synthetic-never-export'};
  let claimed=false,settled=false,expireCount=0;
  const audit=[];
  await registerBackupAlertDeliveryApi(app,{
    store:{
      claim:async kind=>{assert.equal(kind,'backup-health');if(claimed)return null;claimed=true;return{notificationId,claimToken,payload};},
      expireClaims:async kind=>{assert.equal(kind,'backup-health');expireCount++;},
      settle:async (id,token,outcome)=>{if(settled||id!==notificationId||token!==claimToken)return false;assert.equal(outcome,'delivery-uncertain');settled=true;return true;}
    },
    belongsToInstallationBackup:async id=>id===notificationId,
    audit:event=>audit.push(event),
  });
  const invoke=(method,url,authorization,payload)=>app.inject({method,url,headers:authorization?{authorization}:{},payload});
  for(const principal of [undefined,'scoped','reader','operator','browser']){
    assert.ok([401,403].includes((await invoke('POST','/maintenance/backup-alerts/claim',principal)).statusCode));
  }
  assert.equal(claimed,false);
  const response=await invoke('POST','/maintenance/backup-alerts/claim','global');
  assert.equal(response.statusCode,200);assert.equal(response.headers['cache-control'],'no-store');
  const body=response.json();assert.equal(body.notificationId,notificationId);assert.equal(body.claimToken,claimToken);
  assert.equal(body.type,'checkpoint-stale');assert.match(body.message,/checkpoint/i);
  assert.notEqual(body.message,payload.message);
  assert.ok(!response.body.includes('synthetic-never-export')&&!response.body.includes('/not-for-delivery'));
  assert.equal((await invoke('POST','/maintenance/backup-alerts/claim','global')).statusCode,204);
  const receipt={notificationId,claimToken,outcome:'delivery-uncertain'};
  assert.equal((await invoke('POST','/maintenance/backup-alerts/settle','scoped',receipt)).statusCode,403);
  assert.equal((await invoke('POST','/maintenance/backup-alerts/settle','global',{...receipt,notificationId:'cccccccc-cccc-4ccc-8ccc-cccccccccccc'})).statusCode,409);
  assert.equal((await invoke('POST','/maintenance/backup-alerts/settle','global',receipt)).statusCode,200);
  assert.equal((await invoke('POST','/maintenance/backup-alerts/settle','global',receipt)).statusCode,409);
  assert.ok(expireCount>=2);
  assert.ok(!JSON.stringify(audit).includes(claimToken)&&!JSON.stringify(audit).includes('synthetic-never-export'));
});
