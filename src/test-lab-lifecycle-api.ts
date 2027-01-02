import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { hasGlobalPermission, hasProjectPermission, isSessionFresh } from './auth';
import { readSnapshot } from './test-lab-dashboard-api';
import { projectTestLabSnapshot, testLabIdPattern, testLabProjectPattern } from './test-lab-dashboard-contract';
import { exactObject,parseTestLabBinding,TestLabLifecycleError,type TestLabBinding } from './test-lab-lifecycle';
import type { TestLabLifecycleStore } from './test-lab-lifecycle-store';
const root='/api/dashboard/test-lab/lifecycle/projects/:projectKey';
function bad(message='Invalid Test Lab request.'):never{throw new TestLabLifecycleError(message,400);}
function integer(v:unknown,min=1):number{if(typeof v!=='number'||!Number.isSafeInteger(v)||v<min||v>2147483647)return bad();return v;}
function checkedBinding(raw:unknown,project:string,environment?:string){const binding=parseTestLabBinding(raw);if(binding.projectKey!==project||environment&&binding.environmentId!==environment)return bad('Test Lab binding conflicts with path.');return binding;}
function principal(req:FastifyRequest,project:string,role:'viewer'|'operator'|'admin',now:Date,global=false){
  const p=req.auth;if(p?.kind!=='user'||!hasProjectPermission(p,role,project)||global&&!hasGlobalPermission(p,'admin')||role!=='viewer'&&!isSessionFresh(p.authenticatedAt,now.getTime()))throw new TestLabLifecycleError('Verified authorized human session required.',403);return p;
}
async function respond(reply:FastifyReply,operation:()=>Promise<unknown>){
  reply.header('cache-control','no-store');
  try{return await operation();}catch(e){if(e instanceof TestLabLifecycleError)return reply.code(e.statusCode).send({message:e.message});return reply.code(503).send({message:'Test Lab lifecycle unavailable.'});}
}
function path(req:FastifyRequest){const p=req.params as {projectKey:string;environmentId?:string;runId?:string};if(!testLabProjectPattern.test(p.projectKey)||p.environmentId&&!testLabIdPattern.test(p.environmentId)||p.runId&&!testLabIdPattern.test(p.runId)||Object.keys(req.query as object).length)return bad();return p;}
export async function registerTestLabLifecycleApi(app:FastifyInstance,options:{store:TestLabLifecycleStore;snapshotPath?:string;now?:()=>Date;eligible?:(binding:TestLabBinding)=>Promise<boolean>}){
  const now=options.now??(()=>new Date());
  const eligible=options.eligible??(async(binding:TestLabBinding)=>{
    const time=now();const snapshot=await readSnapshot(options.snapshotPath,time);
    const view=projectTestLabSnapshot(snapshot,new Set([binding.projectKey]),time,{project:binding.projectKey});
    return view.environments.some(e=>e.environmentId===binding.environmentId&&e.availability==='available');
  });
  const requireEligible=async(binding:TestLabBinding)=>{if(!await eligible(binding))throw new TestLabLifecycleError('Fresh verified offline environment unavailable.');};
  app.get(root,(req,reply)=>respond(reply,async()=>{const {projectKey}=path(req);principal(req,projectKey,'viewer',now());return options.store.list(projectKey);}));
  app.put(root+'/environments/:environmentId',(req,reply)=>respond(reply,async()=>{
    const {projectKey,environmentId}=path(req);const actor=principal(req,projectKey,'admin',now(),true);
    const raw=exactObject(req.body,['binding','enabled','expectedVersion','confirmed']);if(raw.confirmed!==true||typeof raw.enabled!=='boolean')return bad();
    const b=checkedBinding(raw.binding,projectKey,environmentId);if(raw.enabled)await requireEligible(b);
    return options.store.configure(b,raw.enabled,integer(raw.expectedVersion,0),actor.userId);
  }));
  app.post(root+'/requests',(req,reply)=>respond(reply,async()=>{
    const {projectKey}=path(req);const actor=principal(req,projectKey,'operator',now());
    const raw=exactObject(req.body,['binding','confirmed']);if(raw.confirmed!==true)return bad();const b=checkedBinding(raw.binding,projectKey);await requireEligible(b);
    const result=await options.store.request(b,randomBytes(15).toString('hex'),actor.userId);return reply.code(201).send(result);
  }));
  app.post(root+'/requests/:runId/approve',(req,reply)=>respond(reply,async()=>{
    const {projectKey,runId}=path(req);const actor=principal(req,projectKey,'admin',now());
    const raw=exactObject(req.body,['binding','revision','confirmed']);if(raw.confirmed!==true)return bad();const binding=checkedBinding(raw.binding,projectKey);await requireEligible(binding);
    return options.store.change(projectKey,runId!,{type:'approve',actor:actor.userId,binding,eligible:true,revision:integer(raw.revision)});
  }));
  app.post(root+'/requests/:runId/stop',(req,reply)=>respond(reply,async()=>{
    const {projectKey,runId}=path(req);const actor=principal(req,projectKey,'operator',now());const raw=exactObject(req.body,['revision','confirmed']);if(raw.confirmed!==true)return bad();
    return options.store.change(projectKey,runId!,{type:'stop',actor:actor.userId,revision:integer(raw.revision)});
  }));
}
