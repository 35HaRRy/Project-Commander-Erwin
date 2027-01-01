import assert from 'node:assert/strict';
import { request } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { nativeProviderEndpoint, nativeProviderPublicIpv4, startNativeProviderGateway } from '../dist/native-provider-gateway.js';
import { parseNativeRuntimeProfile, startIsolatedNativeRuntime } from '../dist/native-runtime.js';
const model='synthetic-model';
const payload={model,max_tokens:32,messages:[{role:'user',content:'synthetic only'}]};
function call(socketPath,{path='/v1/messages',method='POST',host='erwin-provider-gateway',headers={},body=payload}={}) {
  const data=Buffer.from(JSON.stringify(body));
  return new Promise((resolve,reject)=>{
    const req=request({socketPath,path,method,agent:false,headers:{host,'content-type':'application/json','content-length':data.length,...headers}},res=>{
      const chunks=[];res.on('data',data=>chunks.push(data));res.on('end',()=>resolve({status:res.statusCode,body:Buffer.concat(chunks).toString()}));
    });req.on('error',reject);req.end(data);
  });
}
test('closed provider endpoint registry and public address boundary reject arbitrary destinations',()=>{
  assert.equal(nativeProviderEndpoint('anthropic-messages','claude-code').host,'api.anthropic.com');
  assert.equal(nativeProviderEndpoint('openai-responses','codex').host,'api.openai.com');
  for(const name of ['https://example.test','127.0.0.1','constructor','openai-responses'])assert.throws(()=>nativeProviderEndpoint(name,'claude-code'),/denied/);
  for(const address of ['127.0.0.1','10.1.1.1','169.254.169.254','192.168.1.1','172.31.1.1','100.64.1.1','198.18.0.1','203.0.113.1','::1','::ffff:127.0.0.1','224.1.1.1'])assert.equal(nativeProviderPublicIpv4(address),false,address);
  assert.equal(nativeProviderPublicIpv4('8.8.8.8'),true);
});
test('private broker admits at most one exact bound model plain-text request and denies pre/post prompt, credentials and alternate routes',async t=>{
  const dir=await mkdtemp(join('/tmp','erwin-native-gateway-'));const path=join(dir,'gateway.sock');
  const seen=[];const gateway=await startNativeProviderGateway(path,'anthropic-messages','claude-code',model,async(endpoint,body)=>{seen.push({host:endpoint.host,body:JSON.parse(body)});return {status:200,contentType:'application/json',body:Buffer.from('{"synthetic":true}')};});
  t.after(async()=>{await gateway.close();await rm(dir,{recursive:true,force:true});});
  assert.equal((await call(path)).status,403);
  assert.throws(()=>gateway.openPrompt('wrong-model',10000),/denied/);
  const close=gateway.openPrompt(model,10000);
  for(const options of [{path:'/wrong'},{path:'https://example.test/v1/messages'},{path:'/v1/messages?query=1'},{host:'example.test'},{method:'GET'},{headers:{authorization:'synthetic'}},{headers:{cookie:'synthetic'}},{headers:{'x-api-key':'synthetic'}}])assert.equal((await call(path,options)).status,403);
  assert.equal((await call(path)).status,200);assert.equal((await call(path)).status,403);close();assert.equal((await call(path)).status,403);
  for(const body of [{...payload,model:'other'},{...payload,max_tokens:99999},{...payload,tools:[]},{...payload,stream:true},{...payload,messages:[{role:'user',content:[{type:'image',url:'https://example.test'}]}]}]){const finish=gateway.openPrompt(model,10000);assert.equal((await call(path,{body})).status,502);finish();}
  const limited=gateway.openPrompt(model,10);assert.equal((await call(path)).status,502);limited();
  assert.deepEqual(seen,[{host:'api.anthropic.com',body:payload}]);
});
test('actual isolated Docker image shim has no direct network and only a gated synthetic broker socket',async t=>{
  const image=execFileSync('docker',['image','inspect','--format','{{.Id}}','erwin-simulation:local'],{encoding:'utf8'}).trim();
  const cwd=await mkdtemp(join(process.cwd(),'.native-gateway-fixture-'));t.after(()=>rm(cwd,{recursive:true,force:true}));
  const code=`const fs=require('fs');const readline=require('readline');const url=process.env.ANTHROPIC_BASE_URL;const okay=/^http:\\/\\/127\\.0\\.0\\.1:\\d+$/.test(url)&&!process.env.ANTHROPIC_API_KEY&&!fs.existsSync('/var/run/docker.sock')&&!fs.existsSync('/run/erwin-rootless/docker.sock')&&fs.readFileSync('/proc/net/route','utf8').trim().split('\\n').length===1; const socket=fs.statSync('/run/erwin-provider.sock');if(!okay||!socket.isSocket()||socket.uid!==process.getuid()||(socket.mode&511)!==384){console.error('synthetic-socket-identity-failed');process.exit(2);}readline.createInterface({input:process.stdin}).on('line',async()=>{const res=await fetch(url+'/v1/messages',{method:'POST',headers:{'content-type':'application/json'},body:${JSON.stringify(JSON.stringify(payload))}});console.log(JSON.stringify({status:res.status}));});`;
  const input={command:'/approved/fixture',args:['-e',code],cwd,env:{},telemetryProvider:'claude-code',roleGuard:{}};
  const entry={command:input.command,args:input.args,image,entrypoint:'/usr/local/bin/node',workspaceRoots:[process.cwd()],providerEndpoint:'anthropic-messages',providerModel:model};
  const profiles=JSON.stringify({'claude-code':entry});
  assert.throws(()=>parseNativeRuntimeProfile(JSON.stringify({'claude-code':{...entry,providerEndpoint:'openai-responses'}}),input),/isolation-unavailable/);
  await assert.rejects(startIsolatedNativeRuntime(input,profiles,true),/isolation-unavailable/);
  let calls=0;const runtime=await startIsolatedNativeRuntime(input,profiles,true,async()=>{calls++;return{status:200,contentType:'application/json',body:Buffer.from('{}')};});
  t.after(()=>runtime.close());
  let diagnostic='';runtime.child.stderr.setEncoding('utf8');runtime.child.stderr.on('data',data=>{diagnostic=(diagnostic+data).slice(-200);});
  const lines=createInterface({input:runtime.child.stdout});const iterator=lines[Symbol.asyncIterator]();
  async function ask(){runtime.child.stdin.write('probe\n');const line=await iterator.next();await new Promise(resolve=>setTimeout(resolve,20));assert.ok(!line.done,diagnostic);return JSON.parse(line.value).status;}
  try {assert.equal(await ask(),403,diagnostic);const close=runtime.openPrompt(model,10000);assert.equal(await ask(),200,diagnostic);assert.equal(await ask(),403,diagnostic);close();assert.equal(await ask(),403,diagnostic);assert.equal(calls,1);} finally {runtime.child.stdin.end();await runtime.close();}
});
