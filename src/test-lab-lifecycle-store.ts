import type { Pool, PoolClient } from 'pg';
import { createTestLabRequest, isTestLabReserved, parseTestLabBinding, sameTestLabBinding, TestLabLifecycleError, transitionTestLabRun, type TestLabBinding, type TestLabRequest, type LifecycleEvent } from './test-lab-lifecycle';
export interface TestLabRegistration { binding:TestLabBinding; enabled:boolean }
export interface TestLabLifecycleView { registrations:TestLabRegistration[]; requests:TestLabRequest[]; execution:'not-connected' }
export interface TestLabLifecycleStore {
  list(project:string):Promise<TestLabLifecycleView>;
  configure(binding:TestLabBinding,enabled:boolean,expectedVersion:number,actor:string):Promise<TestLabRegistration>;
  request(binding:TestLabBinding,runId:string,actor:string):Promise<TestLabRequest>;
  change(project:string,runId:string,event:LifecycleEvent):Promise<TestLabRequest>;
}
interface RegRow { environment_id:string;project_key:string;version:number;profile:string;commit_sha:string;issue:number;pr:number;enabled:boolean }
interface RunRow { run_id:string;binding:unknown;revision:number;status:TestLabRequest['status'];cleanup:TestLabRequest['cleanup'];created_at:Date;updated_at:Date }
const reg=(r:RegRow):TestLabRegistration=>({binding:parseTestLabBinding({projectKey:r.project_key,environmentId:r.environment_id,registrationVersion:r.version,profile:r.profile,commit:r.commit_sha,issue:r.issue,pr:r.pr}),enabled:r.enabled});
const run=(r:RunRow):TestLabRequest=>({runId:r.run_id,binding:parseTestLabBinding(r.binding),revision:r.revision,status:r.status,cleanup:r.cleanup,createdAt:r.created_at.toISOString(),updatedAt:r.updated_at.toISOString()});
async function tx<T>(pool:Pool,action:(c:PoolClient)=>Promise<T>):Promise<T>{
  const c=await pool.connect();try{await c.query('BEGIN');const out=await action(c);await c.query('COMMIT');return out;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
async function lockRegistration(c:PoolClient,id:string){const r=await c.query<RegRow>('SELECT * FROM test_lab_registrations WHERE environment_id=$1 FOR UPDATE',[id]);return r.rows[0]?reg(r.rows[0]):null;}
async function noHold(c:PoolClient,project:string){const r=await c.query("SELECT 1 FROM control_holds WHERE status <> 'lifted' AND (scope='global' OR scope_key=$1) LIMIT 1",[project]);return r.rowCount===0;}
async function event(c:PoolClient,binding:TestLabBinding,runId:string|null,revision:number,type:string,actor:string,at:string,status:string,cleanup:string|null){
  await c.query('INSERT INTO test_lab_lifecycle_events(environment_id,project_key,run_id,revision,event_type,actor_user_id,recorded_at,binding,status,cleanup) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[binding.environmentId,binding.projectKey,runId,revision,type,actor,at,JSON.stringify(binding),status,cleanup]);
}
const conflict=()=>new TestLabLifecycleError('Test Lab registration or request changed; refresh before continuing.');
export function pgTestLabLifecycleStore(pool:Pool,now:()=>Date=()=>new Date()):TestLabLifecycleStore {
  return {
    async list(project){
      const [a,b]=await Promise.all([pool.query<RegRow>('SELECT * FROM test_lab_registrations WHERE project_key=$1 ORDER BY environment_id LIMIT 1000',[project]),pool.query<RunRow>(`SELECT * FROM (
        SELECT * FROM test_lab_run_requests WHERE project_key=$1 AND status NOT IN ('passed','failed','cancelled')
        UNION ALL
        (SELECT * FROM test_lab_run_requests WHERE project_key=$1 AND status IN ('passed','failed','cancelled') ORDER BY created_at DESC,run_id LIMIT 1000)
      ) AS visible_requests ORDER BY created_at DESC,run_id`,[project])]);
      return {registrations:a.rows.map(reg),requests:b.rows.map(run),execution:'not-connected'};
    },
    async configure(raw,enabled,expectedVersion,actor){
      const binding=parseTestLabBinding(raw);if(binding.registrationVersion!==expectedVersion+1)throw conflict();
      return tx(pool,async c=>{
        const current=await lockRegistration(c,binding.environmentId);
        if((current?.binding.registrationVersion??0)!==expectedVersion||current&&current.binding.projectKey!==binding.projectKey)throw conflict();
        if(current){
          const existing=await c.query("SELECT 1 FROM test_lab_run_requests WHERE environment_id=$1 AND status NOT IN ('passed','failed','cancelled') LIMIT 1",[binding.environmentId]);
          if(existing.rowCount&&enabled)throw conflict();
          if(!enabled&&!sameTestLabBinding({...current.binding,registrationVersion:binding.registrationVersion},binding))throw conflict();
          const r=await c.query('UPDATE test_lab_registrations SET version=$2,commit_sha=$3,issue=$4,pr=$5,enabled=$6 WHERE environment_id=$1 AND project_key=$7 AND version=$8',[binding.environmentId,binding.registrationVersion,binding.commit,binding.issue,binding.pr,enabled,binding.projectKey,expectedVersion]);if(r.rowCount!==1)throw conflict();
        }else{
          if(!enabled)throw conflict();
          const r=await c.query('INSERT INTO test_lab_registrations(environment_id,project_key,version,profile,commit_sha,issue,pr,enabled) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING',[binding.environmentId,binding.projectKey,binding.registrationVersion,binding.profile,binding.commit,binding.issue,binding.pr,enabled]);if(r.rowCount!==1)throw conflict();
        }
        await event(c,binding,null,binding.registrationVersion,enabled?'register':'disable',actor,now().toISOString(),enabled?'enabled':'disabled',null);return {binding,enabled};
      });
    },
    async request(raw,runId,actor){
      const binding=parseTestLabBinding(raw);
      return tx(pool,async c=>{
        const current=await lockRegistration(c,binding.environmentId);
        if(!current?.enabled||!sameTestLabBinding(current.binding,binding)||!await noHold(c,binding.projectKey))throw conflict();
        const created=createTestLabRequest(binding,runId,actor,now().toISOString());
        const inserted=await c.query('INSERT INTO test_lab_run_requests(run_id,environment_id,project_key,binding,revision,status,cleanup,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8) ON CONFLICT DO NOTHING',[runId,binding.environmentId,binding.projectKey,JSON.stringify(binding),created.revision,created.status,created.cleanup,created.createdAt]);
        if(inserted.rowCount!==1)throw conflict();
        await event(c,binding,runId,created.revision,'request',actor,created.createdAt,created.status,created.cleanup);return created;
      });
    },
    async change(project,runId,input){
      return tx(pool,async c=>{
        const found=await c.query<RunRow>('SELECT * FROM test_lab_run_requests WHERE run_id=$1 AND project_key=$2',[runId,project]);if(!found.rows[0])throw new TestLabLifecycleError('Test Lab request not found.',404);
        const registration=await lockRegistration(c,run(found.rows[0]).binding.environmentId);
        const locked=await c.query<RunRow>('SELECT * FROM test_lab_run_requests WHERE run_id=$1 AND project_key=$2 FOR UPDATE',[runId,project]);if(!locked.rows[0])throw conflict();
        const before=run(locked.rows[0]);
        const eligibility=input.type==='approve'||input.type==='admit';
        const actual:LifecycleEvent=eligibility?{...input,eligible:input.eligible&&registration?.enabled===true&&sameTestLabBinding(registration.binding,before.binding)&&await noHold(c,project)}:input;
        // Only an internal synthetic test can use runner-side events; the API never exposes them.
        const next=transitionTestLabRun(before,actual,now().toISOString());if(next===before)return before;
        const updated=await c.query('UPDATE test_lab_run_requests SET revision=$1,status=$2,cleanup=$3,updated_at=$4 WHERE run_id=$5 AND project_key=$6 AND revision=$7',[next.revision,next.status,next.cleanup,next.updatedAt,runId,project,before.revision]);if(updated.rowCount!==1)throw conflict();
        if(!isTestLabReserved(next)&&next.cleanup==='unverified')throw conflict();
        await event(c,before.binding,runId,next.revision,actual.type,actual.actor,next.updatedAt,next.status,next.cleanup);return next;
      });
    },
  };
}
