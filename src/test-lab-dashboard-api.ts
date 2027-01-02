import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { authorizedProjectSet, hasAnyProjectPermission, hasProjectPermission } from './auth';
import { parseTestLabSnapshot, projectTestLabSnapshot, TEST_LAB_PROFILE, testLabProjectPattern, testLabIdPattern, type TestLabResult, type TestLabSnapshot } from './test-lab-dashboard-contract';

const base='/api/dashboard/test-lab';
const maxBytes=2*1024**2;
export async function readSnapshot(path:string|undefined,now:Date):Promise<TestLabSnapshot>{
  if(!path)return {schemaVersion:1,environments:[],runs:[]};
  if(!isAbsolute(path))throw Error('Invalid snapshot configuration');
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=await file.stat();
    if(!stat.isFile()||stat.size>maxBytes||(stat.mode&0o022)!==0)throw Error('Invalid snapshot file');
    const data=Buffer.alloc(stat.size+1);
    let offset=0;
    while(offset<data.length){
      const {bytesRead}=await file.read(data,offset,data.length-offset,offset);
      if(bytesRead===0)break;
      offset+=bytesRead;
    }
    if(offset!==stat.size)throw Error('Snapshot changed during read');
    return parseTestLabSnapshot(JSON.parse(data.subarray(0,offset).toString('utf8')),now);
  }finally{await file.close();}
}
function authorized(request:FastifyRequest,project?:string){
  return request.auth?.kind==='user'&&(project?hasProjectPermission(request.auth,'viewer',project):hasAnyProjectPermission(request.auth,'viewer'));
}
function deny(reply:FastifyReply){return reply.code(403).send({message:'Test Lab access denied.'});}
function unavailable(reply:FastifyReply){return reply.code(503).send({message:'Test Lab snapshot unavailable or invalid.'});}
export async function registerTestLabDashboardApi(app:FastifyInstance,options:{snapshotPath?:string;now?:()=>Date}={}){
  const now=options.now??(()=>new Date());
  const snapshotPath=options.snapshotPath;
  app.get(base,async(request,reply)=>{
    reply.header('Cache-Control','no-store');
    if(!authorized(request))return deny(reply);
    const query=request.query as Record<string,unknown>;
    if(Object.keys(query).some(k=>!['project','status','profile'].includes(k))
      ||(query.project!==undefined&&(typeof query.project!=='string'||!testLabProjectPattern.test(query.project)))
      ||(query.status!==undefined&&!['passed','blocked','failed'].some(v=>v===query.status))
      ||(query.profile!==undefined&&query.profile!==TEST_LAB_PROFILE))return reply.code(400).send({message:'Invalid Test Lab filter.'});
    const project=query.project as string|undefined;
    if(project&&!authorized(request,project))return deny(reply);
    const current=now();
    try{return projectTestLabSnapshot(await readSnapshot(snapshotPath,current),authorizedProjectSet(request.auth!),current,{project,status:query.status as TestLabResult|undefined});}
    catch{return unavailable(reply);}
  });
  app.get<{Params:{projectKey:string;environmentId:string;runId:string}}>(base+'/projects/:projectKey/environments/:environmentId/runs/:runId/evidence',async(request,reply)=>{
    reply.header('Cache-Control','no-store');
    const {projectKey,environmentId,runId}=request.params;
    if(!testLabProjectPattern.test(projectKey)||!testLabIdPattern.test(environmentId)||!testLabIdPattern.test(runId))
      return reply.code(400).send({message:'Invalid Test Lab evidence identity.'});
    if(!authorized(request,projectKey))return deny(reply);
    if(Object.keys(request.query as Record<string,unknown>).length)return reply.code(400).send({message:'Invalid Test Lab evidence filter.'});
    const current=now();
    try{
      const view=projectTestLabSnapshot(await readSnapshot(snapshotPath,current),authorizedProjectSet(request.auth!),current,{project:projectKey});
      const run=view.runs.find(r=>r.environmentId===environmentId&&r.runId===runId);
      return run??reply.code(404).send({message:'Test Lab evidence not found.'});
    }catch{return unavailable(reply);}
  });
}
