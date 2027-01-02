#!/usr/bin/env node
// Operator-run, offline-only fixture. No remote daemon, credentials, or arbitrary commands.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, lstatSync, realpathSync, mkdirSync, statfsSync } from 'node:fs';
import { freemem, hostname, homedir } from 'node:os';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateRequest } from './test-lab-contract.mjs';
import { runOfflineReadiness } from './test-lab-runner.mjs';

const exec=promisify(execFile);
const repo=resolve(fileURLToPath(new URL('..',import.meta.url)));
const commandEnv=Object.freeze({PATH:'/usr/local/bin:/usr/bin:/bin',HOME:homedir(),LANG:'C.UTF-8',GIT_OPTIONAL_LOCKS:'0',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'});
const inside=(root,path)=>{const rel=relative(root,path);return rel===''||(!rel.startsWith('..')&&!isAbsolute(rel));};
const fail=reason=>({ok:false,reason});
const resultText=(file)=>readFileSync(file,'utf8');
const empty=out=>!out.trim();
const safeId=/^[a-f0-9]{12,64}$/;
async function run(file,args,env,timeout=15_000) {
  const {stdout}=await exec(file,args,{cwd:repo,env,timeout,maxBuffer:1024*1024,windowsHide:true});
  return stdout.trim();
}
function json(value){return JSON.parse(value);}
const noKeys=x=>x==null||(typeof x==='object'&&Object.keys(x).length===0);

export function createLocalAdapter(artifactRoot) {
  const runtime=()=>`/run/user/${process.getuid?.()}`;
  const socket=()=>join(runtime(),'docker.sock');
  const envFor=plan=>({...commandEnv,XDG_RUNTIME_DIR:runtime(),DOCKER_CONFIG:join(plan.claim,'docker-config')});
  const docker=(plan,...args)=>run('docker',['--host',`unix://${socket()}`,...args],envFor(plan),30_000);
  const compose=(plan,args,timeout=30_000)=>run('docker',['--host',`unix://${socket()}`,'compose','--project-directory',plan.claim,'--env-file','/dev/null','-p',plan.project,'-f',plan.composePath,...args],envFor(plan),timeout);
  async function projectResources(plan) {
    const filter=`label=com.docker.compose.project=${plan.project}`;
    const containers=await docker(plan,'ps','-aq','--filter',filter);
    const networks=await docker(plan,'network','ls','-q','--filter',filter);
    const volumes=await docker(plan,'volume','ls','-q','--filter',filter);
    return {containers,networks,volumes};
  }
  return {
    async preflight(plan) {
      const req=plan.request;
      if (process.platform!=='linux'||!process.getuid||process.getuid()!==req.uid||!req.uid||hostname()!==req.hostname) return fail('identity-mismatch');
      try {
        const actual=await run('git',['-c','core.fsmonitor=false','rev-parse','HEAD'],commandEnv);
        const changes=await run('git',['-c','core.fsmonitor=false','status','--porcelain','--untracked-files=all'],commandEnv);
        if(actual!==req.commit||!empty(changes))return fail('source-mismatch');
      } catch{return fail('source-mismatch');}
      const freeMemoryBytes=freemem();
      let freeDiskBytes;
      try {const fs=statfsSync(plan.claim);freeDiskBytes=fs.bavail*fs.bsize;}catch{return fail('resources-unavailable');}
      if(freeMemoryBytes<2*1024**3||freeDiskBytes<5*1024**3)return fail('resources-unavailable');
      try {
        if(!lstatSync(socket()).isSocket()||lstatSync(socket()).uid!==req.uid||realpathSync(socket())!==socket())return fail('runtime-unavailable');
        mkdirSync(join(plan.claim,'docker-config'),{mode:0o700});
        const options=json(await docker(plan,'info','--format','{{json .SecurityOptions}}'));
        if(!Array.isArray(options)||!options.includes('name=rootless'))return fail('identity-mismatch');
        const dockerRoot=await docker(plan,'info','--format','{{.DockerRootDir}}');
        if(!isAbsolute(dockerRoot)||realpathSync(dockerRoot)!==dockerRoot||!inside(realpathSync(homedir()),dockerRoot))return fail('identity-mismatch');
        const storage=statfsSync(dockerRoot);
        freeDiskBytes=Math.min(freeDiskBytes,storage.bavail*storage.bsize);
        if(freeDiskBytes<5*1024**3)return fail('resources-unavailable');
        await compose(plan,['version']);
      }catch{return fail('runtime-unavailable');}
      try {
        const root=resolve(artifactRoot);
        const manifestPath=join(root,'manifest.json');
        if(realpathSync(root)!==root||!lstatSync(manifestPath).isFile()||realpathSync(manifestPath)!==manifestPath)return fail('image-mismatch');
        const manifest=json(resultText(manifestPath));
        if(manifest.version!==1||manifest.commit!==req.commit||manifest.imageId!==req.images.erwin)return fail('image-mismatch');
        // Same repo's CI artifact verifier checks the sealed archives, not an
        // arbitrary operator-provided assertion. Loading/building is never done here.
        await run(process.execPath,[join(repo,'scripts/ci-artifacts.mjs'),'verify-archives',root],commandEnv,120_000);
        for(const image of Object.values(req.images))if(await docker(plan,'image','inspect','--format','{{.Id}}',image)!==image)return fail('image-mismatch');
      }catch{return fail('image-mismatch');}
      try {
        const existing=await projectResources(plan);
        if(Object.values(existing).some(x=>!empty(x)))return fail('prior-project');
        const config=json(await compose(plan,['config','--format','json']));
        if(config.networks?.default?.internal!==true||Object.keys(config.networks).length!==1)return fail('profile-unavailable');
        const expected=['maintenance-api','migrate','n8n','postgres','temporal'];
        if(JSON.stringify(Object.keys(config.services).sort())!==JSON.stringify(expected))return fail('profile-unavailable');
        for(const s of Object.values(config.services)){
          if(s.privileged||s.build||s.network_mode||s.env_file||s.devices?.length||s.ports?.length
            ||s.volumes?.some(v=>v.type!=='volume')||!Object.values(req.images).includes(s.image)||s.pull_policy!=='never')return fail('profile-unavailable');
        }
      }catch{return fail('profile-unavailable');}
      return {ok:true,freeMemoryBytes,freeDiskBytes};
    },
    async start(plan){await compose(plan,['up','--detach','--no-build','--pull','never','--wait','--wait-timeout','180'],210_000);},
    async verify(plan){
      const expected={postgres:plan.request.images.postgres,migrate:plan.request.images.erwin,temporal:plan.request.images.temporal,'maintenance-api':plan.request.images.erwin,n8n:plan.request.images.n8n};
      const resources=await projectResources(plan);
      const ids=resources.containers.split(/\s+/).filter(Boolean);
      if(ids.length!==5||ids.some(id=>!safeId.test(id)))return false;
      const networks=resources.networks.split(/\s+/).filter(Boolean);
      if(networks.length!==1||!safeId.test(networks[0]))return false;
      const [network]=json(await docker(plan,'network','inspect',networks[0]));
      if(!network.Internal||network.Labels?.['com.docker.compose.project']!==plan.project)return false;
      const seen=new Set();
      for(const id of ids){
        const [c]=json(await docker(plan,'inspect',id));
        const svc=c.Config?.Labels?.['com.docker.compose.service'];
        if(!Object.hasOwn(expected,svc)||seen.has(svc)||c.Config.Labels['com.docker.compose.project']!==plan.project||c.Image!==expected[svc])return false;
        seen.add(svc);
        if(c.HostConfig?.Privileged||!noKeys(c.HostConfig?.PortBindings)||c.Mounts?.some(v=>v.Type!=='volume'||!v.Name?.startsWith(`${plan.project}_`)))return false;
        if(c.HostConfig?.Binds?.some(v=>!v.startsWith(`${plan.project}_`)))return false;
        const attached=Object.values(c.NetworkSettings?.Networks??{});
        if(svc==='migrate') {if(c.State?.Status!=='exited'||c.State.ExitCode!==0)return false;}
        else if(c.State?.Health?.Status!=='healthy'||attached.length!==1||attached[0].NetworkID!==network.Id)return false;
      }
      // A fixed, credential-free private API check from the synthetic n8n process.
      await compose(plan,['exec','-T','n8n','node','-e',"fetch('http://maintenance-api:3001/maintenance/health/ready',{signal:AbortSignal.timeout(5000)}).then(r=>process.exit(r.status===401?0:1)).catch(()=>process.exit(1))"]);
      return seen.size===5;
    },
    async stop(plan){
      await compose(plan,['down','--timeout','10'],60_000);
      const left=await projectResources(plan);
      return empty(left.containers)&&empty(left.networks); // keep named volumes for owner inspection
    },
  };
}

async function main(){
  const [requestPath,evidenceRoot,artifactRoot,...extra]=process.argv.slice(2);
  if(!requestPath||!evidenceRoot||!artifactRoot||extra.length)throw new Error('usage');
  const root=resolve(evidenceRoot);
  if(inside(repo,root)||inside(root,repo))throw new Error('evidence must be separate from checkout');
  const request=validateRequest(json(resultText(requestPath)));
  let interrupted=false;
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{interrupted=true;});
  const outcome=await runOfflineReadiness(request,root,createLocalAdapter(artifactRoot),{aborted:()=>interrupted});
  console.log(JSON.stringify(outcome));
  process.exitCode=outcome.result==='passed'?0:1;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try {await main();} catch{console.error('Test Lab rejected request or could not record evidence.');process.exitCode=2;}
}
