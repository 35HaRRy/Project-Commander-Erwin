import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {registerBackupAlertDeliveryApi,isBackupAlertDeliveryRoute} from '../dist/backup-alert-delivery-api.js';
import {digestRef,parseBackupDeliveryBinding,settlementDecision,validBoundSettlement} from '../dist/backup-alert-delivery-binding.js';

const binding={tokenId:'fixture-consumer',destinationRef:digestRef('synthetic-destination'),senderRef:digestRef('synthetic-sender')};
const notificationId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',claimToken='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const receiptRef=digestRef('synthetic-positive-receipt');
const settlement={notificationId,claimToken,destinationRef:binding.destinationRef,senderRef:binding.senderRef,outcome:'delivered',receiptRef};
const service=(role='admin',scopes=['backup-alert:deliver'],projectKeys=null,tokenId=binding.tokenId)=>({kind:'service',tokenId,name:'fixture',actor:'service:fixture',role,scopes,projectKeys});

test('only exact private dedicated delivery scope and validated configured identity; all other maintenance and browser identities denied',async t=>{
  const app=Fastify();t.after(()=>app.close());
  const principals={consumer:service(),other:service('admin',['backup-alert:deliver'],null,'other'),scoped:service('admin',['backup-alert:deliver'],['ALPHA']),reader:service('admin',['maintenance:read']),legacy:service('admin',['maintenance:write']),mixed:service('admin',['maintenance:write','backup-alert:deliver']),operator:service('operator'),browser:{kind:'user',actor:'user:fixture',globalRole:'admin',projectRoles:{}}};
  app.addHook('onRequest',async req=>{req.auth=principals[req.headers.authorization];});
  let claimed=false,settlements=0;const audit=[];
  await registerBackupAlertDeliveryApi(app,{binding,store:{
    claim:async b=>{assert.deepEqual(b,binding);if(claimed)return null;claimed=true;return {notificationId,claimToken,payload:{type:'checkpoint-failed',secret:'synthetic-never-export'},claimedUntil:new Date(120000).toISOString()};},
    settle:async(b,input)=>{assert.deepEqual(b,binding);settlements++;return input.notificationId===notificationId&&input.claimToken===claimToken;}
  },audit:event=>{audit.push(event);if(event.outcome==='delivered')throw Error('synthetic audit failure');}});
  const invoke=(route,authorization,payload)=>app.inject({method:'POST',url:'/maintenance/backup-alerts/'+route,headers:authorization?{authorization}:{},...(payload?{payload}:{})});
  for(const principal of [undefined,'other','scoped','reader','legacy','mixed','operator','browser'])assert.ok([401,403].includes((await invoke('claim',principal)).statusCode));
  assert.equal(claimed,false);
  assert.equal((await invoke('claim','consumer',{destination:'not-allowed'})).statusCode,400);
  assert.equal(claimed,false);
  const responses=await Promise.all([invoke('claim','consumer',{}),invoke('claim','consumer',{})]);
  assert.deepEqual(responses.map(r=>r.statusCode).sort(),[200,204]);
  const response=responses.find(r=>r.statusCode===200);assert.equal(response.statusCode,200);assert.equal(response.headers['cache-control'],'no-store');
  assert.equal(response.json().destinationRef,binding.destinationRef);assert.equal(response.json().senderRef,binding.senderRef);
  assert.equal(response.json().message,'A coherent recovery checkpoint attempt failed. Check maintenance assurance.');
  assert.ok(!response.body.includes('synthetic-never-export'));assert.equal((await invoke('claim','consumer',{})).statusCode,204);
  for(const bad of [{...settlement,receiptRef:undefined},{...settlement,receiptRef:'invalid'},{...settlement,destinationRef:digestRef('other')},{...settlement,senderRef:digestRef('other')},{...settlement,outcome:'rejected'},{...settlement,rawMessage:'not-allowed'}])assert.ok([400,409].includes((await invoke('settle','consumer',bad)).statusCode));
  assert.equal(settlements,0);assert.equal((await invoke('settle','legacy',settlement)).statusCode,403);
  assert.equal((await invoke('settle','consumer',settlement)).statusCode,200);assert.equal(settlements,1);
  assert.ok(!JSON.stringify(audit).includes(claimToken)&&!JSON.stringify(audit).includes('synthetic-never-export'));
  assert.equal(isBackupAlertDeliveryRoute('POST','/maintenance/backup-alerts/claim'),true);
  for(const [method,path] of [['GET','/maintenance/backup-alerts/claim'],['POST','/maintenance/backups'],['POST','/maintenance/backup-alerts/claim/other']])assert.equal(isBackupAlertDeliveryRoute(method,path),false);
});

test('disabled, invalid, or untrusted configuration never claims anything',async t=>{
  assert.deepEqual(parseBackupDeliveryBinding(JSON.stringify(binding)),binding);
  for(const bad of [undefined,'{}','bad',JSON.stringify({...binding,url:'not-allowed'}),JSON.stringify({...binding,destinationRef:'arbitrary'})])assert.equal(parseBackupDeliveryBinding(bad),null);
  const app=Fastify();t.after(()=>app.close());app.addHook('onRequest',async req=>{req.auth=service();});
  await registerBackupAlertDeliveryApi(app,{binding:null,store:{claim:async()=>assert.fail('claimed while disabled'),settle:async()=>assert.fail('settled while disabled')},audit:()=>{throw Error('synthetic audit failure');}});
  assert.equal((await app.inject({method:'POST',url:'/maintenance/backup-alerts/claim',payload:{}})).statusCode,503);
});

test('durable state transition permits exact positive late receipt, not blind redelivery, mismatched receipt or uncertain rejection',()=>{
  const uncertain={...settlement,outcome:'delivery-uncertain',receiptRef:undefined};const rejected={...settlement,outcome:'rejected',receiptRef:undefined};
  const decide=(prior,ref,state,current,expired,input)=>settlementDecision(prior,ref,state,current,expired,input);
  assert.equal(validBoundSettlement(binding,settlement),true);
  assert.equal(validBoundSettlement(binding,{...settlement,senderRef:digestRef('wrong')}),false);
  assert.equal(decide(null,null,'delivering',true,false,settlement),'apply');
  assert.equal(decide('delivered',receiptRef,'delivered',false,false,settlement),'duplicate');
  assert.equal(decide('delivered',receiptRef,'delivered',false,false,{...settlement,receiptRef:digestRef('different')}),'deny');
  assert.equal(decide(null,null,'delivering',true,false,rejected),'apply');
  assert.equal(decide('rejected',null,'pending',false,false,rejected),'duplicate');
  assert.equal(decide('rejected',null,'delivering',false,false,settlement),'deny');
  assert.equal(decide(null,null,'delivering',true,false,uncertain),'apply');
  assert.equal(decide('delivery-uncertain',null,'uncertain',true,true,uncertain),'duplicate');
  assert.equal(decide('delivery-uncertain',null,'uncertain',true,true,rejected),'deny');
  assert.equal(decide(null,null,'delivering',true,true,rejected),'deny');
  assert.equal(decide('delivery-uncertain',null,'uncertain',true,true,settlement),'apply');
  assert.equal(decide(null,null,'uncertain',false,true,settlement),'deny');
});
