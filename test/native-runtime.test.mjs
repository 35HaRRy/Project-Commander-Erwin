import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { AcpClient } from '../dist/acp-client.js';
import { getRoleContract, RoleSessionGuard } from '../dist/role-contract.js';
import { parseNativeRuntimeProfile, startIsolatedNativeRuntime, installNativeFixtureTransport } from '../dist/native-runtime.js';
const profile = (input, image = 'sha256:' + 'a'.repeat(64)) => JSON.stringify({ 'claude-code': {
  command: input.command, args: input.args ?? [], image, entrypoint: '/usr/local/bin/node', workspaceRoots: [process.cwd()],
} });
const input = { command: '/approved/adapter', args: ['-e', 'fixture'], cwd: process.cwd(), env: {}, telemetryProvider: 'claude-code' };

test('native runtime requires exact trusted provider image and argv, never arbitrary host command', async t => {
  assert.equal(parseNativeRuntimeProfile(profile(input), input).command, input.command);
  for (const changed of [{...input, command:'/other'}, {...input,args:['other']}, {...input,telemetryProvider:'unknown'}]) {
    assert.throws(() => parseNativeRuntimeProfile(profile(input), changed), /native-runtime-isolation-unavailable/);
  }
  assert.throws(() => parseNativeRuntimeProfile(profile(input,'mutable:latest'),input), /native-runtime-isolation-unavailable/);
  const cwd = await mkdtemp(join(process.cwd(), '.native-runtime-no-host-'));
  t.after(() => rm(cwd,{recursive:true,force:true}));
  const marker=join(cwd,'host-started');
  await assert.rejects(AcpClient.start({...input, cwd, command:process.execPath, args:['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'synthetic')`]}), /native-runtime-isolation-unavailable/);
  await assert.rejects(stat(marker), {code:'ENOENT'});
  await assert.rejects(startIsolatedNativeRuntime({...input, env:{ANTHROPIC_API_KEY:'synthetic-marker'}},profile(input),true), /native-runtime-isolation-unavailable/);
});

test('actual isolated Docker native ACP uses read-only filtered project, bounded scratch and host-mediated write', async t => {
  const image = execFileSync('docker', ['image','inspect','--format','{{.Id}}','erwin-simulation:local'], { encoding:'utf8' }).trim();
  const cwd = await mkdtemp(join(process.cwd(), '.native-runtime-test-'));
  t.after(async () => { installNativeFixtureTransport(undefined); await rm(cwd,{recursive:true,force:true}); });
  await writeFile(join(cwd,'ordinary.txt'),'original');
  await writeFile(join(cwd,'.env'),'synthetic-hidden');
  const code = `const fs=require('fs'), readline=require('readline'); const send=x=>process.stdout.write(JSON.stringify(x)+'\\n'); let prompt;
const fail = name => { try { fs.writeFileSync(name,'fixture'); return false } catch { return true } };
readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);
if(m.method==='initialize') send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentCapabilities:{}}});
else if(m.method==='session/new') send({jsonrpc:'2.0',id:m.id,result:{sessionId:'isolated'}});
else if(m.method==='session/prompt') { prompt=m.id; const ok=fail('ordinary.txt')&&fail('fresh.txt')&&fail('.env.new')&&!fs.existsSync('.env')&&!fs.existsSync('/run/erwin-rootless/docker.sock')&&!fs.existsSync('/var/run/docker.sock'); fs.writeFileSync('/tmp/fixture-output','ok'); if(!ok) throw Error('isolation fixture failed'); send({jsonrpc:'2.0',id:'write',method:'fs/write_text_file',params:{sessionId:'isolated',path:process.cwd()+'/ordinary.txt',content:'host-mediated'}}); }
else if(m.id==='write'&&m.result) send({jsonrpc:'2.0',id:prompt,result:{stopReason:'end_turn'}});
});`;
  const options = {...input,cwd,args:['-e',code],roleGuard:new RoleSessionGuard(getRoleContract('implementer'))};
  installNativeFixtureTransport(request => startIsolatedNativeRuntime(request, profile(options,image), true));
  const client = await AcpClient.start({...options,requestHandlers:{
    'fs/write_text_file': async params=>{ assert.equal(params.path,join(cwd,'ordinary.txt')); await writeFile(params.path,params.content); return {}; },
  }});
  try {
    await client.request('initialize',{protocolVersion:1});
    await client.request('session/new',{cwd,mcpServers:[]});
    await client.request('session/prompt',{sessionId:'isolated',prompt:[{type:'text',text:'synthetic fixture'}]});
    assert.equal(await readFile(join(cwd,'ordinary.txt'),'utf8'),'host-mediated');
    assert.equal(await readFile(join(cwd,'.env'),'utf8'),'synthetic-hidden');
  } finally { await client.shutdown(); }
});


test('synthetic Node24 stdin fixtures use automatic ESM detection and can start worker threads with the fixture preload', async t => {
  const directory = await mkdtemp(join(process.cwd(), '.native-runtime-thread-'));
  t.after(() => rm(directory,{recursive:true,force:true}));
  const worker = join(directory,'worker.mjs');
  await writeFile(worker, 'console.log("fixture thread ready");');
  const preload = fileURLToPath(new URL('./fixtures/native-transport-preload.mjs',import.meta.url));
  const result = spawnSync(process.execPath,['-'],{
    input:`import { Worker } from 'node:worker_threads'; new Worker(new URL(${JSON.stringify(pathToFileURL(worker).href)}));`,
    encoding:'utf8',env:{...process.env,ERWIN_NATIVE_FIXTURE_HARNESS:'isolated-ci',NODE_OPTIONS:`--import ${pathToFileURL(preload).href}`},
  });
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/fixture thread ready/);
});

// Synthetic in-memory transport, no executable/profile credentials or model calls.
function rpcFixture(onRequest) {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin.setEncoding('utf8');
  child.stdin.on('data', data => {
    for (const line of data.trim().split('\n')) if (line) {
      const message = JSON.parse(line);
      const result = onRequest(message.method);
      queueMicrotask(() => child.stdout.write(JSON.stringify({jsonrpc:'2.0',id:message.id,result})+'\n'));
    }
  });
  child.stdin.once('finish', () => child.emit('exit',0,null));
  child.kill = () => { child.emit('exit',0,null); return true; };
  return child;
}

test('all roles close a transport cancelled while asynchronous startup is pending, before any RPC', async t => {
  const {runClaudeCodePlanner,PlannerCancelledError} = await import('../dist/claude-planner.js');
  const {runClaudeCodeImplementer,ImplementerCancelledError} = await import('../dist/claude-implementer.js');
  const {runClaudeCodeTestWriter,TestWriterCancelledError} = await import('../dist/claude-test-writer.js');
  const {runReadOnlyReviewer,ReviewerCancelledError} = await import('../dist/codex-reviewer.js');
  t.after(() => installNativeFixtureTransport(undefined));
  const variants = [
    [runClaudeCodePlanner,PlannerCancelledError,{jiraKey:'TEST-1',prompt:'synthetic'}],
    [runClaudeCodeImplementer,ImplementerCancelledError,{writeScope:['ordinary.txt'],prompts:[{phase:'green',text:'synthetic'}]}],
    [runClaudeCodeTestWriter,TestWriterCancelledError,{jiraKey:'TEST-1',prompt:'synthetic'}],
    [runReadOnlyReviewer,ReviewerCancelledError,{request:{target:{number:1},round:1,specification:'synthetic',acceptanceCriteria:['synthetic'],ciEvidence:{},reviewerTier:'mid',reviewerProvider:'codex'}}],
  ];
  for (const [run,Cancelled,extra] of variants) {
    const controller = new AbortController(); const methods = []; let closed = 0;
    installNativeFixtureTransport(async () => {
      await Promise.resolve();
      controller.abort();
      return {child:rpcFixture(method => { methods.push(method); return {}; }),close:async()=>{closed++;}};
    });
    await assert.rejects(run({...input, ...extra, cancellationSignal:controller.signal, timeoutMs:1000}),Cancelled);
    assert.deepEqual(methods,[],Cancelled.name);
    assert.equal(closed,1,Cancelled.name);
  }
});

test('subscription authentication and sign-out deliver the selected provider to the offline profile', async t => {
  const {authenticateProviderConnection,signOutProviderConnection} = await import('../dist/subscription-auth.js');
  t.after(() => installNativeFixtureTransport(undefined));
  const profiles = JSON.stringify(Object.fromEntries(['claude-code','codex'].map((provider,i)=>[provider,{command:`/approved/${provider}`,args:[],image:'sha256:'+String(i+1).repeat(64),entrypoint:'/approved/fixture',workspaceRoots:[process.cwd()]}])));
  const env = {PC_ERWIN_CLAUDE_ACP_COMMAND:'/approved/claude-code',PC_ERWIN_CODEX_ACP_COMMAND:'/approved/codex',PC_ERWIN_ALLOWED_WORKSPACES:process.cwd(),PC_ERWIN_NATIVE_RUNTIME_PROFILES:profiles};
  const seen = []; const methods = [];
  installNativeFixtureTransport(async request => {
    seen.push(parseNativeRuntimeProfile(profiles,request).command);
    return {child:rpcFixture(method => { methods.push(method); return method==='initialize'?{protocolVersion:1,authMethods:[{id:'synthetic',type:'agent'}],agentCapabilities:{auth:{logout:{}}}}:{}; }),close:async()=>{}};
  });
  for (const provider of ['claude-code','codex']) {
    const connection = {id:'fixture',provider,accountAlias:'fixture@example.test',command:`/approved/${provider}`,workspace:process.cwd(),billing:{choice:'subscription'}};
    assert.equal((await authenticateProviderConnection(connection,{env})).status,'completed');
    assert.equal((await signOutProviderConnection(connection,{env})).status,'completed');
  }
  assert.deepEqual(seen,['/approved/claude-code','/approved/claude-code','/approved/codex','/approved/codex']);
  assert.deepEqual(methods,['initialize','authenticate','initialize','logout','initialize','authenticate','initialize','logout']);
});


test('provider gateway cannot open without an admitted capacity lease and approved prompt',async t=>{
  const methods=[];let opens=0;
  installNativeFixtureTransport(async()=>({child:rpcFixture(method=>{methods.push(method);return{};}),close:async()=>{},openPrompt:()=>{opens++;return()=>{};}}));
  t.after(()=>installNativeFixtureTransport(undefined));
  const client=await AcpClient.start({...input,roleGuard:new RoleSessionGuard(getRoleContract('implementer')),telemetryRole:'implementer',model:'synthetic-model'});
  try {await assert.rejects(client.request('session/prompt',{sessionId:'fixture',prompt:[{type:'text',text:'synthetic'}]}),/native-provider-prompt-not-authorized/);assert.equal(opens,0);assert.deepEqual(methods,[]);} finally {await client.shutdown();}
});
